const express = require('express');
const { authenticate, requireRole } = require('../auth/auth.middleware');
const userController = require('./user.controller');

const router = express.Router();

router.get('/restaurants', userController.listRestaurants);
router.get('/', authenticate, requireRole('ADMIN'), userController.listUsers);
router.get('/:id', authenticate, requireRole('ADMIN'), userController.getUser);

module.exports = router;
