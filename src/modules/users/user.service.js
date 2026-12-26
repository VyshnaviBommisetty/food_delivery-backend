const { prisma } = require('../../db/prisma');
const { PUBLIC_USER_SELECT } = require('../auth/auth.service');
const { ApiError } = require('../../utils/ApiError');

async function listUsers({ role, page = 1, limit = 20 }) {
  const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const safePage = Math.max(Number(page) || 1, 1);
  const skip = (safePage - 1) * safeLimit;
  const where = role ? { role } : {};

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: PUBLIC_USER_SELECT,
      orderBy: { createdAt: 'desc' },
      skip,
      take: safeLimit,
    }),
    prisma.user.count({ where }),
  ]);

  return {
    users,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.ceil(total / safeLimit),
    },
  };
}

async function listRestaurants() {
  return prisma.restaurant.findMany({
    where: { isOpen: true },
    select: {
      id: true,
      name: true,
      address: true,
      lat: true,
      lng: true,
      isOpen: true,
      avgPrepMinutes: true,
    },
    orderBy: { name: 'asc' },
  });
}

async function getUserById(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: PUBLIC_USER_SELECT,
  });
  if (!user) throw ApiError.notFound('User not found', 'USER_NOT_FOUND');
  return user;
}

module.exports = {
  listUsers,
  listRestaurants,
  getUserById,
};
