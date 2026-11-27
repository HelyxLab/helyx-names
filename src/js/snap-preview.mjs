import { mountSnapConnection } from './snap-connection.mjs';

mountSnapConnection(
  window,
  document.getElementById('install-snap'),
  document.getElementById('refresh-snap'),
  document.getElementById('snap-status'),
);
