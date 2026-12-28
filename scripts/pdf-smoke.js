(async () => {
  try {
    await __gaiaDebug.waitHome();
    // 按条件等待而不是固定睡眠：PDF 重排在不同机器、不同负载下耗时不同，
    // 固定 500ms 会在渲染较慢时把“还没排完”误判为失败。超时后返回最后一次状态，由断言报出真实问题。
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const fits = (layout) => layout.pdfStageWidth <= layout.readerWidth && layout.pdfStageHeight <= layout.readerHeight;
    const waitFor = async (predicate, timeout) => {
      const started = Date.now();
      let layout = __gaiaDebug.getReaderLayoutState();
      while (!predicate(layout) && Date.now() - started < (timeout || 6000)) {
        await delay(60);
        layout = __gaiaDebug.getReaderLayoutState();
      }
      return layout;
    };

    await __gaiaDebug.openBook({ path: window.__PDF_SMOKE_PATH, format: 'pdf', title: 'pdf-fixture' });
    const single = await waitFor((layout) => layout.format === 'pdf' && layout.pdfVisiblePages.join(',') === '1' && layout.pdfZoomMode === 'fit-page' && fits(layout));
    const singleFits = single.pdfVisiblePages.join(',') === '1' && single.pdfZoomMode === 'fit-page' && fits(single);

    __gaiaDebug.setMode('spread');
    // 工具栏因“双页配对”按钮出现而换行后，版心变矮，应用会按新尺寸追排一次；这里等到追排完成。
    const oddSpread = await waitFor((layout) => layout.pdfVisiblePages.join(',') === '1,2' && layout.pdfPairing === 'odd-first' && fits(layout));
    const oddSpreadFits = oddSpread.pdfVisiblePages.join(',') === '1,2' && oddSpread.pdfPairing === 'odd-first' && fits(oddSpread);

    await __gaiaDebug.nextPage();
    const nextSpread = await waitFor((layout) => layout.pdfVisiblePages.join(',') === '3,4' && fits(layout));
    __gaiaDebug.togglePdfPairing();
    const evenSpread = await waitFor((layout) => layout.pdfVisiblePages.join(',') === '2,3' && layout.pdfPairing === 'even-first' && fits(layout));
    const pairingWorks = nextSpread.pdfVisiblePages.join(',') === '3,4' && evenSpread.pdfVisiblePages.join(',') === '2,3' &&
      evenSpread.pdfPairing === 'even-first' && fits(nextSpread) && fits(evenSpread);

    __gaiaDebug.cyclePdfZoomMode();
    const fitWidth = await waitFor((layout) => layout.pdfZoomMode === 'fit-width');
    __gaiaDebug.cyclePdfZoomMode();
    const manualZoom = await waitFor((layout) => layout.pdfZoomMode === 'manual');
    __gaiaDebug.setPdfZoom(0.1);
    const manual = await waitFor((layout) => layout.pdfZoomMode === 'manual' && Math.abs(layout.pdfScale - 0.1) < 0.001);
    const zoomModesWork = fitWidth.pdfZoomMode === 'fit-width' && manual.pdfZoomMode === 'manual' && Math.abs(manual.pdfScale - 0.1) < 0.001;

    __gaiaDebug.cyclePdfZoomMode();
    const searchRun = await __gaiaDebug.runBookSearch('PDF TEST PAGE 3');
    const searchActivated = await __gaiaDebug.activateBookSearchResult(0);
    const searchLayout = await waitFor((layout) => layout.pdfVisiblePages.includes(3));
    const searchWorks = searchRun.results > 0 && searchActivated.highlightCount > 0 && searchLayout.pdfVisiblePages.includes(3);
    return JSON.stringify({ singleFits, oddSpreadFits, pairingWorks, zoomModesWork, searchWorks, single, oddSpread, nextSpread, evenSpread, fitWidth, manualZoom, manual, searchRun, searchActivated, searchLayout });
  } catch (error) {
    console.error('PDF_SMOKE_ERROR', error && (error.stack || error.message || String(error)));
    return 'ERROR';
  }
})();
