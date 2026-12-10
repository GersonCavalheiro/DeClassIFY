const tabDocuments = new Map();
const zoteroOperations = new Map();
const navigationFilter = { urls: ["<all_urls>"], types: ["main_frame", "sub_frame"] };
const documentFilter = {
  urls: ["<all_urls>"],
  types: ["main_frame", "sub_frame", "object", "xmlhttprequest"],
};

chrome.webRequest.onBeforeRequest.addListener(({ tabId, requestId, type, frameId }) => {
  if (tabId < 0) return;
  if (type === "main_frame") {
    tabDocuments.set(tabId, { requestId, embeddedPdfs: new Map(), pdfViewers: new Map() });
  } else {
    tabDocuments.get(tabId)?.pdfViewers.delete(frameId);
  }
}, navigationFilter);

chrome.tabs.onRemoved.addListener((tabId) => tabDocuments.delete(tabId));

chrome.runtime.onMessage.addListener(handleRuntimeMessage);
chrome.webRequest.onHeadersReceived.addListener(handleHeadersReceived, documentFilter, ["responseHeaders"]);

/* ==========================
   HANDLERS
========================== */

// Handles all runtime messages
function handleRuntimeMessage(message, sender, sendResponse) {
  switch (message.type || message.action) {
    case "content-script-ready":
      sendResponse({ url: getDocumentPdf(sender) });
      break;

    case "open-pdf-file-picker":
      chrome.tabs.create({ url: chrome.runtime.getURL("pdf-viewer.html") }).catch(console.error);
      break;

    case "reserveZoteroImport":
    case "resumeZoteroUpload":
    case "uploadFile":
      runZoteroOperation(message).then(
        (result) => sendResponse({ success: true, ...result }),
        (error) => sendResponse({ success: false, error: error.message, status: error.status })
      );
      return true;

    case "get-redirect-url":
      sendResponse({ url: chrome.identity.getRedirectURL("zotero") });
      return true;

    case "launch-auth-popup":
      launchAuthPopup(message.url, sendResponse);
      return true;

    case "background-fetch":
      backgroundFetch(message.payload, sendResponse);
      return true;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  port.onMessage.addListener((msg) => {
    if (msg.type !== "background-fetch-with-chunks") return;

    const url = getDocumentPdf(port.sender);
    if (!url || url !== msg.payload?.url) {
      port.postMessage({ type: "error", message: "The PDF no longer matches the current document." });
      return;
    }
    backgroundFetchChunked(url, port);
  });
});

function handleHeadersReceived(details) {
  const tab = tabDocuments.get(details.tabId);
  if (!tab || details.statusCode < 200 || details.statusCode >= 300 ||
      details.statusCode === 204 || details.statusCode === 205) return;

  const getHeader = (name) => details.responseHeaders?.find(
    (header) => header.name.toLowerCase() === name
  )?.value?.split(";", 1)[0].trim().toLowerCase();

  const contentType = getHeader("content-type");
  if (details.type === "sub_frame" && contentType === "text/html") {
    const pdfUrl = getViewerPdfUrl(details);
    if (pdfUrl) {
      tab.pdfViewers.set(details.frameId, { pdfUrl, parentDocumentId: details.parentDocumentId });
    }
    return;
  }

  if (contentType !== "application/pdf") return;

  if (details.type === "xmlhttprequest") {
    const viewer = tab.pdfViewers.get(details.frameId);
    if (viewer?.pdfUrl === details.url && viewer.parentDocumentId === details.parentDocumentId) {
      announceEmbeddedPdf(tab, details.tabId, viewer.parentDocumentId, details.url);
    }
    return;
  }

  if (getHeader("content-disposition") === "attachment") return;
  if (details.type === "main_frame") {
    if (tab.requestId === details.requestId) {
      tab.pdfUrl = details.url;
    }
    return;
  }

  const documentId = details.parentDocumentId ?? details.documentId;
  const frameId = details.parentDocumentId ? details.parentFrameId : details.frameId;
  if (frameId !== 0 || !documentId) return;

  announceEmbeddedPdf(tab, details.tabId, documentId, details.url);
}

function getViewerPdfUrl({ url, parentFrameId, parentDocumentId }) {
  if (parentFrameId !== 0 || !parentDocumentId) return null;

  const viewer = new URL(url);
  if (!/\/pdf[.-]?js(?:-dist)?\/(?:web\/)?viewer\.html$/i.test(viewer.pathname)) return null;
  const file = viewer.searchParams.get("file");
  if (!file) return null;

  try {
    const pdf = new URL(file, viewer);
    if (!["http:", "https:"].includes(pdf.protocol)) return null;
    pdf.hash = "";
    return pdf.href;
  } catch {
    return null;
  }
}

function announceEmbeddedPdf(tab, tabId, documentId, url) {
  tab.embeddedPdfs.set(documentId, url);
  chrome.tabs.sendMessage(tabId, { type: "pdfUrlDetected", url }, {
    documentId,
  }).catch(() => {
    // The document can still retrieve the URL when its content script starts.
  });
}

function getDocumentPdf(sender) {
  if (sender.frameId !== 0 || !sender.tab || !sender.url) return null;

  const tab = tabDocuments.get(sender.tab.id);
  if (tab?.pdfUrl && sender.url.split("#", 1)[0] === tab.pdfUrl) {
    return tab.pdfUrl;
  }
  return tab?.embeddedPdfs.get(sender.documentId) ?? null;
}

/* ==========================
   UPLOAD HANDLING
========================== */

async function runZoteroOperation(message) {
  const { action, userId, itemKey, parentItemKey, hash } = message;
  const validKey = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/;

  if (!/^\d+$/.test(userId)) throw new Error("Invalid Zotero user ID.");
  if (action === "reserveZoteroImport") {
    if (!/^[a-f0-9]{32}$/.test(hash) || (parentItemKey !== false && !validKey.test(parentItemKey))) {
      throw new Error("Invalid Zotero import identity.");
    }

    const key = `zotero-import:${userId}:${parentItemKey || "-"}:${hash}`;
    return serializeZoteroOperation(key, async () => {
      const stored = (await chrome.storage.local.get(key))[key];
      if (stored) return stored;

      const alphabet = "23456789ABCDEFGHIJKLMNPQRSTUVWXY";
      const values = crypto.getRandomValues(new Uint8Array(8));
      const reservation = { itemKey: Array.from(values, (value) => alphabet[value & 31]).join("") };
      await chrome.storage.local.set({ [key]: reservation });
      return reservation;
    });
  }

  if (!validKey.test(itemKey)) throw new Error("Invalid Zotero attachment key.");
  const key = `zotero-upload:${userId}:${itemKey}`;
  return serializeZoteroOperation(key, async () => {
    let uploadKey = (await chrome.storage.local.get(key))[key];
    if (uploadKey) {
      const registered = await registerZoteroUpload(message, uploadKey);
      await chrome.storage.local.remove(key);
      if (registered) return { registered: true };
    }

    if (action === "resumeZoteroUpload") return { registered: false };

    const { uploadLinkJson, blobBuffer } = message;
    await sendZoteroFile(uploadLinkJson, blobBuffer);
    uploadKey = uploadLinkJson.uploadKey;
    await chrome.storage.local.set({ [key]: uploadKey });
    const registered = await registerZoteroUpload(message, uploadKey);
    await chrome.storage.local.remove(key);
    if (!registered) throw new Error("The Zotero upload authorization expired. Resume the import to try again.");
    return { registered: true };
  });
}

async function serializeZoteroOperation(key, operation) {
  const previous = zoteroOperations.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(operation);
  zoteroOperations.set(key, pending);
  try {
    return await pending;
  } finally {
    if (zoteroOperations.get(key) === pending) zoteroOperations.delete(key);
  }
}

async function sendZoteroFile({ url, contentType, prefix, suffix, uploadKey }, blobBuffer) {
  if (!uploadKey || typeof prefix !== "string" || typeof suffix !== "string" || !contentType) {
    throw new Error("Zotero did not return a valid upload authorization.");
  }

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: new Blob([prefix, new Uint8Array(blobBuffer), suffix]),
  });
  if (response.status !== 201) {
    throw Object.assign(new Error(`Zotero file upload failed (HTTP ${response.status}).`), {
      status: response.status,
    });
  }
}

async function registerZoteroUpload({ apiKey, userId, itemKey }, uploadKey) {
  const response = await fetch(`https://api.zotero.org/users/${userId}/items/${itemKey}/file`, {
    method: "POST",
    headers: {
      "Zotero-API-Key": apiKey,
      "Zotero-API-Version": "3",
      "If-None-Match": "*",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ upload: uploadKey }),
  });

  if (response.ok) return true;
  // An invalid or expired upload key can be replaced by requesting a fresh authorization.
  if ([400, 404, 410].includes(response.status)) return false;
  throw Object.assign(new Error(`Zotero upload registration failed (HTTP ${response.status}).`), {
    status: response.status,
  });
}

/* ==========================
   AUTH / FETCH
========================== */

function launchAuthPopup(url, sendResponse) {
  chrome.identity.launchWebAuthFlow(
    { url, interactive: true },
    (redirectUrl) => {
      if (chrome.runtime.lastError || !redirectUrl) {
        sendResponse({ error: chrome.runtime.lastError?.message });
      } else {
        sendResponse({ redirectUrl });
      }
    }
  );
}

function backgroundFetch(payload, sendResponse) {
  const { url, method, headers, body } = payload;

  fetch(url, { method, headers, body })
    .then(async (res) => {
      const text = await res.text();
      sendResponse({ status: res.status, data: text });
    })
    .catch((err) => {
      console.error("Background fetch error:", err);
      sendResponse({ error: err.message });
    });
}

async function backgroundFetchChunked(url, port) {
  const controller = new AbortController();
  const onDisconnect = () => controller.abort();
  const chunkSize = 128 * 1024;
  port.onDisconnect.addListener(onDisconnect);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`PDF download failed (HTTP ${response.status}).`);
    }
    if (response.status === 206) {
      throw new Error("The server returned only part of the PDF.");
    }
    if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/html") {
      throw new Error("The server returned a web page instead of a PDF.");
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const totalChunks = Math.ceil(bytes.length / chunkSize);
    port.postMessage({ type: "start", totalChunks });

    for (let index = 0; index < totalChunks; index++) {
      const start = index * chunkSize;
      port.postMessage({
        type: "chunk",
        index,
        data: Array.from(bytes.subarray(start, start + chunkSize)),
      });
    }
    port.postMessage({ type: "end" });
  } catch (error) {
    if (!controller.signal.aborted) {
      port.postMessage({ type: "error", message: error.message });
    }
  } finally {
    port.onDisconnect.removeListener(onDisconnect);
  }
}
