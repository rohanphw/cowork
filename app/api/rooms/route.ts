import { enterRoom, roomRoute } from "../../../lib/room/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return roomRoute(() => enterRoom(request));
}
