const { asyncHandler } = require('../../utils/asyncHandler');
const authService = require('./auth.service');

const register = asyncHandler(async (req, res) => {
  const { user, token } = await authService.registerCustomer(req.body);
  res.status(201).json({
    success: true,
    message: 'Customer registered successfully',
    token,
    user,
  });
});

const login = asyncHandler(async (req, res) => {
  const { user, token } = await authService.login(req.body);
  res.status(200).json({
    success: true,
    message: 'Login successful',
    token,
    user,
  });
});

const me = asyncHandler(async (req, res) => {
  const user = await authService.getProfile(req.user.id);
  res.status(200).json({
    success: true,
    user,
  });
});

const provision = asyncHandler(async (req, res) => {
  const { user, token } = await authService.provisionAccount(req.body);
  res.status(201).json({
    success: true,
    message: `${user.role} account provisioned successfully`,
    token,
    user,
  });
});

module.exports = {
  register,
  login,
  me,
  provision,
};
