const { asyncHandler } = require('../../utils/asyncHandler');
const userService = require('./user.service');

const listUsers = asyncHandler(async (req, res) => {
  const data = await userService.listUsers(req.query);
  res.status(200).json({ success: true, ...data });
});

const listRestaurants = asyncHandler(async (_req, res) => {
  const restaurants = await userService.listRestaurants();
  res.status(200).json({ success: true, restaurants });
});

const getUser = asyncHandler(async (req, res) => {
  const user = await userService.getUserById(req.params.id);
  res.status(200).json({ success: true, user });
});

module.exports = {
  listUsers,
  listRestaurants,
  getUser,
};
