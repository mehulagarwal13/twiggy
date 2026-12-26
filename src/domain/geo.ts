import { config } from "../config.ts";

export interface Point { lat: number; lng: number }

export function distanceKm(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export const travelMinutes = (a: Point, b: Point) => Math.ceil((distanceKm(a, b) / config.riderKmPerHour) * 60);

export function withinOpenHours(hours: string, now = new Date()): boolean {
  const [open, close] = hours.split("-").map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  });
  const ist = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return close > open ? ist >= open && ist < close : ist >= open || ist < close;
}
