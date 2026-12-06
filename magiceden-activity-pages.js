function activityTimestamp(row) {
  const raw = row?.blockTime ?? row?.block_time ?? row?.blocktime ?? row?.time ??
    row?.createdAt ?? row?.created_at ?? row?.timestamp ?? row?.ts ?? null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw < 1000000000000 ? raw * 1000 : raw;
  if (typeof raw === 'string') {
    if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Fetch recent collection activity using Magic Eden's documented 1,000-row
 * maximum. Continue paging until the page is short or its oldest row is
 * outside the requested lookback. The hard page ceiling prevents a malformed
 * or unexpectedly unbounded upstream response from monopolizing the scanner.
 */
async function fetchRecentActivityPages(fetchPage, options = {}) {
  const limit = Math.min(1000, Math.max(1, Number(options.limit) || 1000));
  const cutoff = Number(options.cutoff) || (Date.now() - 24 * 60 * 60 * 1000);
  const maxPages = Math.min(100, Math.max(1, Number(options.maxPages) || 50));
  let offset = Math.max(0, Number(options.startOffset) || 0);
  let pages = 0;
  let rowsFetched = 0;
  let truncated = false;
  let finished = false;

  while (pages < maxPages) {
    const rows = await fetchPage(offset, limit);
    const pageRows = Array.isArray(rows) ? rows : [];
    pages++;
    rowsFetched += pageRows.length;
    if (typeof options.onPage === 'function') await options.onPage(pageRows, { offset, page: pages });

    if (pageRows.length < limit) { finished = true; break; }
    const oldestTimestamp = activityTimestamp(pageRows[pageRows.length - 1]);
    if (oldestTimestamp !== null && oldestTimestamp < cutoff) { finished = true; break; }
    offset += limit;
  }

  if (!finished && pages === maxPages && rowsFetched >= pages * limit) truncated = true;
  return { pages, rowsFetched, truncated, nextOffset: finished ? 0 : offset };
}

function getMagicEdenActivityScanPlan(mode, savedOffset = 0) {
  const hot = mode === 'hot';
  return {
    offset: hot ? 0 : Math.max(0, Number(savedOffset) || 0),
    persistOffset: !hot
  };
}

module.exports = { activityTimestamp, fetchRecentActivityPages, getMagicEdenActivityScanPlan };
