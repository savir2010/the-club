// The team moves a delivery along (confirmed → packed → out → delivered, or canceled) and assigns
// its driver. The member's tracking page follows within a couple of seconds.
import { denied, isAdmin } from "@/lib/admin/auth";
import { DRIVERS } from "@/lib/admin/drivers";
import { updateOrder, type OrderStatus } from "@/lib/admin/store";

export const runtime = "nodejs";

const STATUSES: OrderStatus[] = ["confirmed", "packed", "out", "delivered", "canceled"];

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isAdmin(req)) return denied();
  const b = (await req.json().catch(() => ({}))) as { status?: string; driver?: string | null };
  if (b.status && !STATUSES.includes(b.status as OrderStatus)) return Response.json({ message: "Unknown status." }, { status: 400 });
  const driver = b.driver === undefined ? undefined : b.driver === null ? null : DRIVERS.find((d) => d.id === b.driver);
  if (driver === undefined && b.driver !== undefined) return Response.json({ message: "Unknown driver." }, { status: 400 });
  const o = await updateOrder((await params).id, { status: b.status as OrderStatus | undefined, driver });
  return o ? Response.json({ ok: true, order: o }) : Response.json({ message: "No such order." }, { status: 404 });
}
