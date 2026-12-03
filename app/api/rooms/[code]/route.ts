import { actInRoom, pollRoom, roomRoute } from "../../../../lib/room/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ code: string }> };

export function GET(request: Request, context: Context) {
  return roomRoute(async () => pollRoom(request, (await context.params).code));
}

export function POST(request: Request, context: Context) {
  return roomRoute(async () => actInRoom(request, (await context.params).code));
}
