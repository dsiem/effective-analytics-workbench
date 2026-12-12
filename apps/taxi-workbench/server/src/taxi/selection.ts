import type { Filters } from "@effective-analytics/taxi-contracts/filters";

// The snapshot stores wall-clock timestamps to microsecond precision.
export const tripInput = ({ from, to, zip }: Filters) => ({
  from: from ? `${from} 00:00:00` : null,
  to: to ? `${to} 23:59:59.999999` : null,
  zip: zip ?? null,
});

export const tripPredicates = [
  ["from", "tpep_pickup_datetime", "gte"],
  ["to", "tpep_pickup_datetime", "lte"],
  ["zip", "pickup_zip", "eq"],
] as const;
