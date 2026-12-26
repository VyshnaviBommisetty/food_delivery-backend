const { asyncHandler } = require('../../utils/asyncHandler');
const riderService = require('./rider.service');

const updateLocation = asyncHandler(async (req, res) => {
  const rider = await riderService.updateLocation(req.user, req.params.id, req.body);
  res.status(200).json({
    success: true,
    message: 'Rider location updated',
    rider,
  });
});

const getRider = asyncHandler(async (req, res) => {
  const rider = await riderService.getRiderProfile(req.user, req.params.id);
  res.status(200).json({
    success: true,
    rider,
  });
});

const updateAvailability = asyncHandler(async (req, res) => {
  const rider = await riderService.updateAvailability(
    req.user,
    req.params.id,
    req.body.isAvailable
  );
  res.status(200).json({
    success: true,
    message: 'Rider availability updated',
    rider,
  });
});

const getOffers = asyncHandler(async (req, res) => {
  const offers = await riderService.getRiderOffers(req.user, req.params.id);
  res.status(200).json({
    success: true,
    offers,
  });
});

const acceptOffer = asyncHandler(async (req, res) => {
  const assignment = await riderService.acceptOffer(
    req.user,
    req.params.id,
    req.params.offerId
  );
  res.status(200).json({
    success: true,
    message: 'Offer accepted and order assigned',
    assignment,
  });
});

const rejectOffer = asyncHandler(async (req, res) => {
  const result = await riderService.rejectOffer(
    req.user,
    req.params.id,
    req.params.offerId
  );
  res.status(200).json({
    success: true,
    message: 'Offer rejected; redispatch queued',
    ...result,
  });
});

module.exports = {
  updateLocation,
  getRider,
  updateAvailability,
  getOffers,
  acceptOffer,
  rejectOffer,
};
