import type { APIRoute } from "astro";

import { ok } from "../../../modules/_shared/api-response";
import { listModules } from "../../../modules";
import { describeProcessHealth } from "../../../lib/server/supervisor-status";

// SSR dinamis — endpoint ini harus berjalan per-request di atas server
// (@astrojs/node), bukan file statis hasil build. Lihat astro.config.mjs.
//
// Issue #1506 (ADR-0172 Decision 3.5): dengan APP_PROCESS_COUNT > 1 jawaban
// ini datang dari SATU worker acak di balik port bersama, jadi `status` juga
// memuat pandangan supervisor tentang semua worker. Saudara yang mati atau
// belum siap membuat status "degraded" sampai primary me-restart-nya. Kode
// HTTP tetap 200 dengan sengaja: ini liveness (lihat Dockerfile.production);
// kegagalan yang harus dilihat orkestrator tetap lewat primary yang keluar
// non-nol saat budget restart habis. Pada satu proses (bawaan) bentuk body
// tidak berubah.
export const GET: APIRoute = async () => {
  const processHealth = describeProcessHealth();

  return ok({
    status: processHealth.status,
    service: "awcms",
    runtime: "bun",
    moduleCount: listModules().length,
    ...(processHealth.processes ? { processes: processHealth.processes } : {}),
    generatedAt: new Date().toISOString()
  });
};
