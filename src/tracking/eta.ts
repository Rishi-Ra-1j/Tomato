import type { Coordinates } from '../locations/storage';

const radians = Math.PI / 180;

export function haversineKm(from: Coordinates, to: Coordinates): number {
  const latitude = (to.lat - from.lat) * radians;
  const longitude = ((((to.lng - from.lng + 180) % 360) + 360) % 360 - 180) * radians;
  const a = Math.sin(latitude / 2) ** 2
    + Math.cos(from.lat * radians) * Math.cos(to.lat * radians) * Math.sin(longitude / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

export function estimateTravelSeconds(
  rider: Coordinates, restaurant: Coordinates, destination: Coordinates, pickedUp: boolean,
  roadMultiplier = 1.3, speedKmh = 20,
): number {
  const distance = pickedUp
    ? haversineKm(rider, destination)
    : haversineKm(rider, restaurant) + haversineKm(restaurant, destination);
  return Math.round(distance * roadMultiplier / speedKmh * 3600);
}
