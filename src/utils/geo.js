const EARTH_RADIUS_KM = 6371;
const AVG_RIDER_SPEED_KMH = 22; // Realistic single-city urban scooter speed

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle Haversine distance in kilometers.
 */
function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

/**
 * Bounding box approximation for fast indexed SQL pre-filtering before exact Haversine sort.
 */
function getBoundingBox(lat, lng, radiusKm) {
  const latDelta = radiusKm / 111.32;
  const cosLat = Math.max(Math.cos(toRadians(lat)), 0.01);
  const lngDelta = radiusKm / (111.32 * cosLat);
  return {
    minLat: lat - latDelta,
    maxLat: lat + latDelta,
    minLng: lng - lngDelta,
    maxLng: lng + lngDelta,
  };
}

/**
 * Estimate travel minutes for a given distance in km using urban average speed.
 */
function estimateTravelMinutes(distanceKm, bufferMinutes = 3) {
  if (distanceKm === null || distanceKm === undefined || Number.isNaN(distanceKm)) {
    return null;
  }
  const travel = (distanceKm / AVG_RIDER_SPEED_KMH) * 60;
  return Math.max(2, Math.ceil(travel + bufferMinutes));
}

/**
 * Compute estimated delivery timestamp based on current order status, restaurant prep time,
 * rider location, and delivery destination.
 */
function calculateEta({
  orderStatus,
  restaurantLat,
  restaurantLng,
  avgPrepMinutes = 15,
  riderLat,
  riderLng,
  deliveryLat,
  deliveryLng,
  now = new Date(),
}) {
  if (orderStatus === 'DELIVERED' || orderStatus === 'CANCELLED') {
    return null;
  }

  let totalMinutes = 0;
  const hasDeliveryCoords =
    typeof deliveryLat === 'number' && typeof deliveryLng === 'number';
  const hasRiderCoords = typeof riderLat === 'number' && typeof riderLng === 'number';

  const restToCustomerKm = hasDeliveryCoords
    ? haversineDistanceKm(restaurantLat, restaurantLng, deliveryLat, deliveryLng)
    : 3.5; // Default city median trip when delivery coords omitted

  if (orderStatus === 'PLACED') {
    totalMinutes = avgPrepMinutes + 5 + estimateTravelMinutes(restToCustomerKm, 4);
  } else if (orderStatus === 'ACCEPTED') {
    totalMinutes = Math.max(8, avgPrepMinutes - 3) + estimateTravelMinutes(restToCustomerKm, 4);
  } else if (orderStatus === 'READY') {
    const riderToRestKm = hasRiderCoords
      ? haversineDistanceKm(riderLat, riderLng, restaurantLat, restaurantLng)
      : 1.5;
    totalMinutes =
      estimateTravelMinutes(riderToRestKm, 2) + estimateTravelMinutes(restToCustomerKm, 3);
  } else if (orderStatus === 'PICKED_UP') {
    const remainingKm =
      hasRiderCoords && hasDeliveryCoords
        ? haversineDistanceKm(riderLat, riderLng, deliveryLat, deliveryLng)
        : restToCustomerKm;
    totalMinutes = estimateTravelMinutes(remainingKm, 2);
  }

  return new Date(now.getTime() + totalMinutes * 60 * 1000);
}

module.exports = {
  haversineDistanceKm,
  getBoundingBox,
  estimateTravelMinutes,
  calculateEta,
  AVG_RIDER_SPEED_KMH,
};
