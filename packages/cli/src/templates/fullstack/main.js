const status = globalThis.document.querySelector('#status');
try {
  const response = await globalThis.fetch('/api/health');
  status.textContent = response.ok ? 'API connected' : 'API unavailable';
} catch {
  status.textContent = 'API unavailable';
}
