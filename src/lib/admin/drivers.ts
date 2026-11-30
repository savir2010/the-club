// The delivery team the admin can assign (demo roster built from the fictional names and fleet in
// agent/data/compliance.json).
import compliance from "../../../agent/data/compliance.json";
import type { Driver } from "./store";

export const DRIVERS: Driver[] = compliance.drivers.first.slice(0, 6).map((first, i) => {
  const v = compliance.fleet[i % compliance.fleet.length];
  return { id: `d${i + 1}`, name: `${first} ${compliance.drivers.last[i]}`, vehicle: `${v.color} ${v.make} ${v.model}`, plate: v.plate };
});
