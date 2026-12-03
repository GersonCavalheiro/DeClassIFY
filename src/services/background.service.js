export class BackgroundService {
  async reserveZoteroImport(userId, parentItemKey, hash) {
    return this._sendZoteroMessage({ action: "reserveZoteroImport", userId, parentItemKey, hash });
  }

  async resumeZoteroUpload(apiKey, userId, itemKey) {
    return this._sendZoteroMessage({ action: "resumeZoteroUpload", apiKey, userId, itemKey });
  }

  async sendUploadToBackground(apiKey, userId, uploadLinkJson, bytes, itemKey) {
    return this._sendZoteroMessage({
      action: "uploadFile",
      uploadLinkJson,
      blobBuffer: Array.from(bytes),
      itemKey,
      apiKey,
      userId,
    });
  }

  async _sendZoteroMessage(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.success) {
      const error = new Error(response?.error || "Zotero did not confirm the import step.");
      error.status = response?.status;
      throw error;
    }
    return response;
  }

  async fetch(url, { method = "GET", headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          type: "background-fetch",
          payload: { url, method, headers, body },
        },
        (res) => {
          if (chrome.runtime.lastError || !res) {
            reject(chrome.runtime.lastError || new Error("No response"));
          } else if (res.error) {
            reject(new Error(res.error));
          } else {
            resolve(res);
          }
        }
      );
    });
  }

  async fetchWithChunks(url, { signal } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const port = chrome.runtime.connect();
      const chunks = [];
      let expectedChunks;
      let totalLength = 0;

      const onDisconnect = () => {
        signal?.removeEventListener("abort", onAbort);
        const reason = chrome.runtime.lastError?.message;
        reject(new Error(reason
          ? `PDF transfer disconnected: ${reason}`
          : "PDF transfer disconnected before completion."));
      };

      const close = () => {
        signal?.removeEventListener("abort", onAbort);
        port.onDisconnect.removeListener(onDisconnect);
        port.disconnect();
      };
      const fail = (message) => {
        close();
        reject(new Error(message));
      };
      const onAbort = () => {
        close();
        reject(signal.reason);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      port.onDisconnect.addListener(onDisconnect);
      port.onMessage.addListener((msg) => {
        switch (msg.type) {
          case "start":
            if (expectedChunks !== undefined || !Number.isSafeInteger(msg.totalChunks) || msg.totalChunks < 0) {
              fail("Invalid PDF transfer start.");
              return;
            }
            expectedChunks = msg.totalChunks;
            break;

          case "chunk":
            if (expectedChunks === undefined || msg.index !== chunks.length ||
                chunks.length >= expectedChunks || !Array.isArray(msg.data) ||
                msg.data.length === 0 ||
                msg.data.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
              fail("Invalid or out-of-order PDF chunk.");
              return;
            }
            chunks.push(Uint8Array.from(msg.data));
            totalLength += msg.data.length;
            break;

          case "end": {
            if (expectedChunks === undefined || chunks.length !== expectedChunks) {
              fail("PDF transfer ended with missing chunks.");
              return;
            }

            try {
              const bytes = new Uint8Array(totalLength);
              let offset = 0;
              for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.length;
              }
              close();
              resolve(bytes.buffer);
            } catch (error) {
              fail(error.message);
            }
            break;
          }

          case "error":
            fail(msg.message);
            break;

          default:
            fail("Unexpected PDF transfer message.");
        }
      });

      port.postMessage({
        type: "background-fetch-with-chunks",
        payload: { url },
      });
    });
  }

}

const backgroundService = new BackgroundService();
export default backgroundService;
