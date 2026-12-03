<script>
  import { onMount, tick } from "svelte";
  import Popup from "./Popup.svelte";
  import DeclassifyService from "./services/declassify.service.js";
  import { readChromePdf, readPdfFile } from "./services/pdf-source.service.js";

  const declassify = new DeclassifyService();
  const controller = new AbortController();

  let sourceDocument;
  let pdf;
  let canvas;
  let canvasError = "";
  let loadError = "";
  let loading = true;
  let rendering = false;
  let pageNumber = 1;
  let loadingTask;
  let renderTask;
  let streamInfo;

  async function renderPage(number) {
    rendering = true;
    canvasError = "";
    try {
      const page = await pdf.getPage(number);
      controller.signal.throwIfAborted();
      const viewport = page.getViewport({ scale: 1.5 });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      renderTask = page.render({ canvas, viewport });
      await renderTask.promise;
      pageNumber = number;
    } catch (error) {
      if (!controller.signal.aborted) canvasError = error.message;
    } finally {
      renderTask = null;
      rendering = false;
    }
  }

  async function openDocument(readDocument) {
    loading = true;
    loadError = "";
    canvasError = "";
    pdf = null;
    sourceDocument = null;
    try {
      await tick();
      await loadingTask?.destroy();
      loadingTask = null;
      const document = await readDocument();
      controller.signal.throwIfAborted();
      loadingTask = await declassify.loadPdf(document, { render: true });
      controller.signal.throwIfAborted();
      const openedPdf = await loadingTask.promise;
      sourceDocument = document;
      pdf = openedPdf;
      await tick();
      await renderPage(1);
    } catch (error) {
      if (!controller.signal.aborted) loadError = error.message;
    } finally {
      loading = false;
    }
  }

  async function openNativeViewer() {
    await chrome.mimeHandler.abortAndFallbackToNativeHandler();
  }

  async function openChromeStream() {
    try {
      streamInfo = await chrome.mimeHandler?.getStreamInfo();
    } catch {
      // The file picker is a regular extension page with no MIME stream.
      return;
    }
    if (!streamInfo || controller.signal.aborted) return;

    const { ignoredDomains = [] } = await chrome.storage.local.get("ignoredDomains");
    const ignored = ignoredDomains.includes(new URL(streamInfo.originalUrl).hostname);
    await openDocument(async () => {
      const document = await readChromePdf(streamInfo, controller.signal);
      if (ignored) {
        await openNativeViewer();
        controller.signal.throwIfAborted();
      }
      return document;
    });
  }

  function selectFile(event) {
    const file = event.currentTarget.files[0];
    event.currentTarget.value = "";
    if (file) openDocument(() => readPdfFile(file));
  }

  onMount(() => {
    openChromeStream().catch((error) => {
      if (!controller.signal.aborted) loadError = error.message;
    }).finally(() => { loading = false });
    return () => {
      controller.abort();
      renderTask?.cancel();
      loadingTask?.destroy().catch(console.error);
    };
  });
</script>

<header>
  <strong>DeClassIFY</strong>
  {#if sourceDocument}<span>{sourceDocument.filename}</span>{/if}
  <label>
    Open PDF
    <input type="file" accept="application/pdf,.pdf" on:change={selectFile} disabled={loading || rendering}>
  </label>
  {#if streamInfo}
    <button on:click={openNativeViewer} disabled={loading}>Open in Chrome viewer</button>
  {/if}
</header>

<main>
  {#if loadError}<p role="alert">{loadError}</p>{/if}
  {#if loading}<p role="status">Opening PDF…</p>{/if}
  {#if canvasError}<p role="alert">{canvasError}</p>{/if}
  {#if pdf}
    <nav aria-label="PDF pages">
      <button on:click={() => renderPage(pageNumber - 1)} disabled={rendering || pageNumber <= 1}>Previous</button>
      <span aria-live="polite">{pageNumber} / {pdf.numPages}</span>
      <button on:click={() => renderPage(pageNumber + 1)} disabled={rendering || pageNumber >= pdf.numPages}>Next</button>
    </nav>
    <canvas bind:this={canvas} aria-label="PDF page"></canvas>
    <Popup {sourceDocument} {pdf} open />
  {/if}
</main>

<style>
  :global(body) { margin: 0; background: #e9edf0; color: #18252d; font-family: system-ui, sans-serif; }
  header, nav { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; padding: .75rem 1rem; }
  header { background: #fff; }
  header span { overflow-wrap: anywhere; }
  main { text-align: center; }
  nav { justify-content: center; }
  canvas { display: block; max-width: calc(100% - 2rem); height: auto; margin: 0 auto 2rem; background: #fff; }
</style>
