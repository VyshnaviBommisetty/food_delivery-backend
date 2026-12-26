const express = require('express');
const { z } = require('zod');
const { validate } = require('../../middleware/validate.middleware');
const evaluationController = require('./evaluation.controller');

const router = express.Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(200).default(0),
  restaurants: z.number().int().min(0).max(50).default(0),
  customers: z.number().int().min(0).max(200).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 16.5, lng: 80.6 }),
  rider_capacity: z.number().int().min(1).max(10).default(1),
});

router.post(
  '/actors',
  validate(actorsSchema, 'body', 'Invalid eval actors payload'),
  evaluationController.createEvalActors
);

module.exports = router;
