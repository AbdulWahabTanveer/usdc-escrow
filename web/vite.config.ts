import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Page and API share an origin, here through this proxy and in production through yours. The session
// cookie stays first-party and the API needs no CORS.
const proxy = {
  '/v1': 'http://127.0.0.1:4200',
  '/rpc': { target: 'http://127.0.0.1:8547', rewrite: () => '/' },
};
const server = { port: 3200, strictPort: true, proxy };

export default defineConfig({ plugins: [react()], server, preview: server });
