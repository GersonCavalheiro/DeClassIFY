import backgroundService from "./background.service.js";

function filenameFromUrl(url) {
  const name = new URL(url).pathname.split("/").pop();
  if (!name) return "document.pdf";
  let filename = name;
  try {
    filename = decodeURIComponent(name);
  } catch {
    // Keep the original segment if it contains malformed percent escapes.
  }
  filename = filename.replace(/[\/\\]/g, "_");
  return /\.pdf$/i.test(filename) ? filename : `${filename}.pdf`;
}

function pdfDocument(bytes, sourceUrl, filename) {
  const header = new TextDecoder().decode(bytes.subarray(0, 1024));
  if (/^\s*(?:<!doctype html|<html|<head|<body)\b/i.test(header)) {
    throw new Error("The server returned a web page instead of a PDF.");
  }
  if (!header.includes("%PDF-")) {
    throw new Error("The response does not contain a valid PDF header.");
  }
  return { bytes, sourceUrl, filename };
}

async function readResponse(response) {
  if (!response.ok) {
    throw new Error(`PDF download failed (HTTP ${response.status}).`);
  }
  if (response.status === 206) {
    throw new Error("The server returned only part of the PDF.");
  }
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/html") {
    throw new Error("The server returned a web page instead of a PDF.");
  }
  return new Uint8Array(await response.arrayBuffer());
}

export async function readDetectedPdf(url, signal) {
  const source = new URL(url);
  source.hash = "";
  let response;
  if (["http:", "https:"].includes(source.protocol) && source.origin === window.location.origin) {
    try {
      response = await fetch(source, { credentials: "same-origin", signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
    }
  }

  const bytes = response
    ? await readResponse(response)
    : new Uint8Array(await backgroundService.fetchWithChunks(source.href, { signal }));
  signal?.throwIfAborted();
  return pdfDocument(bytes, source.href, filenameFromUrl(source.href));
}

export async function readChromePdf(streamInfo, signal) {
  const response = await fetch(streamInfo.streamUrl, { signal });
  const bytes = await readResponse(response);
  return pdfDocument(bytes, streamInfo.originalUrl, filenameFromUrl(streamInfo.originalUrl));
}

export async function readPdfFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return pdfDocument(bytes, null, file.name);
}
