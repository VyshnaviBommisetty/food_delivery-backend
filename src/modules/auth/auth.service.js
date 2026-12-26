const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { prisma } = require('../../db/prisma');
const { env } = require('../../config/env');
const { ApiError } = require('../../utils/ApiError');

const BCRYPT_SALT_ROUNDS = env.NODE_ENV === 'test' ? 6 : 10;

const PUBLIC_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  phone: true,
  role: true,
  createdAt: true,
  updatedAt: true,
  restaurant: {
    select: {
      id: true,
      name: true,
      address: true,
      lat: true,
      lng: true,
      isOpen: true,
      avgPrepMinutes: true,
    },
  },
  rider: {
    select: {
      id: true,
      isAvailable: true,
      lat: true,
      lng: true,
      lastLocationAt: true,
      maxCapacity: true,
      activeDeliveries: true,
    },
  },
};

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      role: user.role,
      email: user.email,
    },
    env.JWT_SECRET,
    {
      expiresIn: env.JWT_EXPIRES_IN,
      issuer: 'tomato-live',
    }
  );
}

function verifyToken(token) {
  return jwt.verify(token, env.JWT_SECRET, {
    issuer: 'tomato-live',
  });
}

async function hashPassword(plainPassword) {
  return bcrypt.hash(plainPassword, BCRYPT_SALT_ROUNDS);
}

/**
 * Public registration always creates CUSTOMER accounts only.
 */
async function registerCustomer({ email, password, name, phone }) {
  const normalizedEmail = email.trim().toLowerCase();

  const existing = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    select: { id: true },
  });
  if (existing) {
    throw ApiError.conflict('An account with this email already exists', 'EMAIL_EXISTS');
  }

  const passwordHash = await hashPassword(password);

  const user = await prisma.user.create({
    data: {
      email: normalizedEmail,
      passwordHash,
      name: name.trim(),
      phone: phone ? phone.trim() : null,
      role: 'CUSTOMER',
    },
    select: PUBLIC_USER_SELECT,
  });

  const token = signToken(user);
  return { user, token };
}

async function login({ email, password }) {
  const normalizedEmail = email.trim().toLowerCase();

  const userWithSecret = await prisma.user.findUnique({
    where: { email: normalizedEmail },
    include: {
      restaurant: {
        select: {
          id: true,
          name: true,
          address: true,
          lat: true,
          lng: true,
          isOpen: true,
          avgPrepMinutes: true,
        },
      },
      rider: {
        select: {
          id: true,
          isAvailable: true,
          lat: true,
          lng: true,
          lastLocationAt: true,
          maxCapacity: true,
          activeDeliveries: true,
        },
      },
    },
  });

  if (!userWithSecret) {
    throw ApiError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const validPassword = await bcrypt.compare(password, userWithSecret.passwordHash);
  if (!validPassword) {
    throw ApiError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const { passwordHash: _removed, ...user } = userWithSecret;
  const token = signToken(user);
  return { user, token };
}

async function getProfile(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: PUBLIC_USER_SELECT,
  });
  if (!user) {
    throw ApiError.notFound('User not found', 'USER_NOT_FOUND');
  }
  return user;
}

/**
 * Privileged account provisioning for RESTAURANT, RIDER, or ADMIN accounts.
 * Requires either an authenticated ADMIN user or valid X-Admin-Provision-Key.
 */
async function provisionAccount({
  email,
  password,
  name,
  phone,
  role,
  restaurant,
  rider,
}) {
  const normalizedEmail = email.trim().toLowerCase();
  const passwordHash = await hashPassword(password);

  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: normalizedEmail,
        passwordHash,
        name: name.trim(),
        phone: phone ? phone.trim() : null,
        role,
      },
    });

    if (role === 'RESTAURANT') {
      await tx.restaurant.create({
        data: {
          ownerId: created.id,
          name: restaurant?.name || name.trim(),
          address: restaurant?.address || null,
          lat: restaurant?.lat ?? 16.5,
          lng: restaurant?.lng ?? 80.6,
          avgPrepMinutes: restaurant?.avgPrepMinutes ?? 15,
        },
      });
    } else if (role === 'RIDER') {
      await tx.rider.create({
        data: {
          userId: created.id,
          isAvailable: rider?.isAvailable ?? true,
          maxCapacity: rider?.maxCapacity ?? 1,
          lat: rider?.lat ?? null,
          lng: rider?.lng ?? null,
          lastLocationAt:
            typeof rider?.lat === 'number' && typeof rider?.lng === 'number'
              ? new Date()
              : null,
        },
      });
    }

    return tx.user.findUnique({
      where: { id: created.id },
      select: PUBLIC_USER_SELECT,
    });
  });

  const token = signToken(user);
  return { user, token };
}

module.exports = {
  PUBLIC_USER_SELECT,
  signToken,
  verifyToken,
  hashPassword,
  registerCustomer,
  login,
  getProfile,
  provisionAccount,
};
