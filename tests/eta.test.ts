import { estimateTravelSeconds, haversineKm } from '../src/tracking/eta';

test('calculates a known equatorial distance and handles identical points', () => {
  expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(111.1949, 3);
  expect(haversineKm({ lat: 25.5941, lng: 85.1376 }, { lat: 25.5941, lng: 85.1376 })).toBe(0);
});

test('crosses the antimeridian and keeps antipodal distances finite', () => {
  expect(haversineKm({ lat: 0, lng: 179.5 }, { lat: 0, lng: -179.5 })).toBeCloseTo(111.1949, 3);
  expect(haversineKm({ lat: 0, lng: 180 }, { lat: 0, lng: -180 })).toBe(0);
  expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(Math.PI * 6371, 5);
});

test('includes both legs before pickup and the direct leg after pickup', () => {
  const rider = { lat: 0, lng: 0 };
  const restaurant = { lat: 0, lng: 1 };
  const destination = { lat: 0, lng: 0.5 };
  const before = estimateTravelSeconds(rider, restaurant, destination, false);
  const after = estimateTravelSeconds(rider, restaurant, destination, true);
  expect(before).toBe(Math.round(166.7923899668 * 1.3 / 20 * 3600));
  expect(after).toBe(Math.round(55.5974633223 * 1.3 / 20 * 3600));
  expect(estimateTravelSeconds(rider, restaurant, destination, true, 1, 50))
    .toBe(Math.round(55.5974633223 / 50 * 3600));
});
