import { createSignalsService } from "../../../lib/signals-server.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

const service = createSignalsService();

export async function GET(request) {
  return service.handle(request);
}

export async function POST(request) {
  return service.handle(request);
}
