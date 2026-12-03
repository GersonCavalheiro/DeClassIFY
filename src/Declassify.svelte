<script>
  import Popup from './Popup.svelte';
  import { onMount } from 'svelte';

  let modalHost;

  onMount(() => {
    let popup;
    let mounted = true;

    function showPdf(url) {
      if (!mounted || !url || popup) return;

      const shadowRoot = modalHost.attachShadow({ mode: 'open' });
      popup = new Popup({ target: shadowRoot, props: { url } });
    }

    function onMessage(message) {
      if (message.type === 'pdfUrlDetected') {
        showPdf(message.url);
      }
    }

    chrome.runtime.onMessage.addListener(onMessage);
    if (document.contentType === 'application/pdf') {
      showPdf(window.location.href);
    } else {
      chrome.runtime.sendMessage({ type: 'content-script-ready' }).then(
        (response) => showPdf(response?.url),
        () => {}
      );
    }

    return () => {
      mounted = false;
      chrome.runtime.onMessage.removeListener(onMessage);
      popup?.$destroy();
    };
  });
</script>

<div bind:this={modalHost}></div>
