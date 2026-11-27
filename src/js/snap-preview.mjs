import { mountSnapConnection } from './snap-connection.mjs';

mountSnapConnection(window, {
  install: document.getElementById('install-snap'),
  refresh: document.getElementById('refresh-snap'),
  clear: document.getElementById('clear-snap-request'),
  status: document.getElementById('snap-status'),
  requestStatus: document.getElementById('snap-request-status'),
});
