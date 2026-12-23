/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs';
import { defineConfig, loadEnv } from 'vite';
import preact from '@preact/preset-vite';
import tailwindcss from '@tailwindcss/vite';
import type { Plugin } from 'vite';
import { configDefaults } from 'vitest/config';

// Content Security Policy for built pages (the dev server injects inline
// scripts, so not there). Scripts and styles only from the router itself;
// inline style attributes are needed by the charts and components. Requests
// may go to other addresses: after a change that moves the router, netui
// checks its new address (and the demo build fetches nothing else). uhttpd
// cannot send headers, so this is a <meta>; framing is refused in main.tsx.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self' http: https:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

const csp = (): Plugin => ({
  name: 'netui-csp',
  apply: 'build',
  transformIndexHtml: (html) => html.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
});

// Modules only the lazily loaded screens use (import() in App, SystemPage,
// VpnPage, lib/oui, and the lazy cards): whole folders for Diagnostics, Setup, System, VPN and Routing & DNS. Everything else goes into the one entry chunk: left alone,
// rolldown splits the modules the entry shares with lazy chunks into a
// common chunk that loads up front anyway and compresses worse (+2 KB).
// A module missing here still works; it just loads with the entry.
const LAZY =
  /src\/(features\/(diagnostics|setup|system|vpn|routing|health|people|history|topology|insights|firewall)\/|features\/dashboard\/HealthBanner\.tsx|model\/(health|healthHooks|people|history|diagnostics|vpnClient|tailscale|tunnel|addons|backup|doh|routing|system|vpn|reconnect|forceDns|dnsLocal|offloadBypasses|bufferbloat|topologyUplinks|wanChoice|multiwanEdit|switchChip|repeater|topology)\.ts|api\/(diagnostics|tailscale|tunnel|backup)\.ts|lib\/ouiFull\.ts|components\/(AddonDialog|AddonsList)\.tsx|features\/networks\/ApPortsView\.tsx|features\/devices\/(AgentUpdates|SshKey)\.tsx|features\/internet\/(SpeedTest|Offload|MultiWanDrawer|Wan2)\.tsx|features\/clients\/(DeviceWan|RepeaterNote)\.tsx|api\/ssh\.ts|model\/ssh\.ts|app\/searchIndex\.ts|model\/(access|accessHooks)\.ts|components\/(AccessDiagram|accessNodes)\.tsx|features\/clients\/AccessTab\.tsx)/;

// The demo build's simulated router (src/demo and the fixtures it reads):
// its own chunk, so the entry does not carry ~45 KB of fixtures.
const DEMO = /src\/demo\/|test\/fixtures\//;

// Tests expect US English dates and numbers ("Nov 14, 2026", "16,293"); the
// UI itself formats in the browser's locale. Node takes its default locale
// from the environment at startup, so set it here, before Vitest forks its
// workers, whatever the machine's locale (issue #23).
if (process.env.VITEST) process.env.LC_ALL = 'en_US.UTF-8';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const routerUrl = env.ROUTER_URL || 'http://192.168.1.1';
  // Shown in System > About. A release build takes it from the tag
  // (release.yml sets NETUI_VERSION); otherwise package.json.
  const version = env.NETUI_VERSION || JSON.parse(readFileSync('package.json', 'utf8')).version;

  return {
    // Served from /www/netui/ on the router; relative base keeps assets working
    // whatever path uhttpd exposes it under.
    base: './',
    plugins: [preact(), tailwindcss(), csp()],
    define: { __NETUI_VERSION__: JSON.stringify(version) },
    server: {
      proxy: {
        '/ubus': { target: routerUrl, changeOrigin: true, secure: false },
      },
    },
    build: {
      target: 'es2022',
      reportCompressedSize: true,
      // The bundled dependencies' license notices, linked from System > About.
      // .txt: uhttpd serves it as text/plain, where .md would download.
      license: { fileName: 'licenses.txt' },
      rolldownOptions: {
        output: { codeSplitting: { groups: [{ name: 'index', test: (id: string) => !LAZY.test(id) && !DEMO.test(id) }] } },
      },
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./test/setup.ts'],
      // Against an OpenWrt VM only (scripts/test-vm.sh, test/vm/vitest.config.ts).
      exclude: [...configDefaults.exclude, 'test/vm/**'],
      // Room for findBy* waits (5 s, test/setup.ts) on a busy machine or CI runner.
      testTimeout: 15_000,
      // Externalized deps would load the real `react` peer instead of preact/compat.
      server: { deps: { inline: ['@tanstack/react-query'] } },
    },
  };
});
