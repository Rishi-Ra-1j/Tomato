import { delayReasons } from '../support/delay';

const id = { type: 'string', format: 'uuid' };
const token = { type: 'string' };
const role = { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] };
const actor = {
  type: 'object',
  required: ['id', 'token'],
  additionalProperties: false,
  properties: { id, token },
};

function jsonBody(schema: object) {
  return { required: true, content: { 'application/json': { schema } } };
}

function jsonResponse(description: string, schema: object) {
  return { description, content: { 'application/json': { schema } } };
}

const invalidInput = { description: 'Invalid request input' };

const bearer = [{ bearerAuth: [] }];
const money = { type: 'number', minimum: 0, maximum: 9999999999.99, multipleOf: 0.01 };
const coordinates = {
  type: 'object', additionalProperties: false, required: ['lat', 'lng'],
  properties: {
    lat: { type: 'number', minimum: -85.05112878, maximum: 85.05112878 },
    lng: { type: 'number', minimum: -180, maximum: 180 },
  },
};
const items = {
  type: 'array', minItems: 1, maxItems: 50,
  items: {
    type: 'object', additionalProperties: false, required: ['name', 'quantity', 'price'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 120 },
      quantity: { type: 'integer', minimum: 1, maximum: 1000 },
      price: money,
    },
  },
};
const orderStatus = {
  type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
};
const summaryProperties = {
  id, status: orderStatus, total: money,
  payment_status: { type: 'string', enum: ['PENDING', 'PAID'] },
  dispatch_status: { type: 'string', enum: ['UNASSIGNED', 'ASSIGNED'] },
  rider_id: { ...id, nullable: true },
};
const summary = { type: 'object', required: Object.keys(summaryProperties), properties: summaryProperties };
const timestamp = { type: 'string', format: 'date-time', nullable: true };
const detailProperties = {
  ...summaryProperties, restaurant_id: id, items, delivery_location: coordinates,
  created_at: { ...timestamp, nullable: false }, paid_at: timestamp, accepted_at: timestamp,
  ready_at: timestamp, assigned_at: timestamp, picked_up_at: timestamp, delivered_at: timestamp,
  cancelled_at: timestamp, expected_arrival_at: timestamp,
};
const details = { type: 'object', required: Object.keys(detailProperties), properties: detailProperties };
const orderId = { name: 'id', in: 'path', required: true, schema: id };
const unauthorized = { description: 'Authentication failed' };
const forbidden = { description: 'Operation forbidden' };
const missingOrder = { description: 'Order not found' };

const delayReason = { type: 'string', enum: delayReasons };
const delayEvidenceProperties = {
  status: orderStatus,
  payment_status: { type: 'string', enum: ['PENDING', 'PAID'] },
  assigned: { type: 'boolean' },
  rider_online: { type: 'boolean', nullable: true },
  timestamp_field: { type: 'string', nullable: true },
  timestamp,
  elapsed_seconds: { type: 'number', nullable: true },
  threshold_seconds: { type: 'integer', nullable: true },
  explanation: { type: 'string' },
};

export const openapi = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '0.1.0' },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths: {
    '/health': {
      get: {
        summary: 'Process liveness',
        responses: { '200': { description: 'Process is alive' } },
      },
    },
    '/ready': {
      get: {
        summary: 'PostgreSQL and Redis readiness',
        responses: {
          '200': { description: 'Dependencies are reachable' },
          '503': { description: 'A dependency is unavailable' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Sign in with an email and password',
        requestBody: jsonBody({
          type: 'object',
          additionalProperties: false,
          required: ['email', 'password'],
          properties: { email: { type: 'string', format: 'email' }, password: { type: 'string', format: 'password' } },
        }),
        responses: {
          '200': jsonResponse('Signed in', {
            type: 'object',
            required: ['user', 'token'],
            properties: { token, user: { type: 'object', required: ['id', 'role'], properties: { id, role } } },
          }),
          '400': invalidInput,
          '401': { description: 'Authentication failed' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List pending and unexpired offers owned by the authenticated rider',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: id }],
        responses: {
          '200': jsonResponse('Current offers', {
            type: 'object', required: ['offers'], additionalProperties: false,
            properties: {
              offers: {
                type: 'array', items: {
                  type: 'object', required: ['offer_id', 'order_id'], additionalProperties: false,
                  properties: { offer_id: id, order_id: id },
                },
              },
            },
          }),
          '400': invalidInput, '401': unauthorized, '403': forbidden,
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Accept an owned offer or replay its successful acceptance',
        security: bearer,
        parameters: [
          { name: 'id', in: 'path', required: true, schema: id },
          { name: 'offerId', in: 'path', required: true, schema: id },
        ],
        responses: {
          '200': jsonResponse('Assignment accepted', {
            type: 'object', required: ['offer_id', 'order_id', 'rider_id', 'status'],
            properties: { offer_id: id, order_id: id, rider_id: id, status: { type: 'string', enum: ['ACCEPTED'] } },
          }),
          '400': invalidInput, '401': unauthorized, '403': forbidden,
          '404': { description: 'Offer not found' },
          '409': { description: 'Offer expired, order or offer state conflicts, or rider is offline' },
          '503': { description: 'Rider location storage unavailable for a new acceptance' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: "Update the authenticated rider's location",
        description: 'Returns the observation accepted by Redis, or the current stored observation if the submitted update is older.',
        security: bearer,
        parameters: [{ name: 'id', in: 'path', required: true, schema: id }],
        requestBody: jsonBody(coordinates),
        responses: {
          '200': jsonResponse('Current observation at the time of the write', {
            type: 'object',
            required: ['rider_id', 'lat', 'lng', 'last_seen_at'],
            properties: {
              rider_id: id, ...coordinates.properties, last_seen_at: { type: 'string', format: 'date-time' },
            },
          }),
          '400': invalidInput, '401': unauthorized, '403': forbidden,
          '404': { description: 'Rider profile not found' },
          '503': { description: 'Rider location storage unavailable' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Ask for support about an order as its owning customer',
        security: bearer,
        requestBody: jsonBody({
          type: 'object', additionalProperties: false, required: ['order_id', 'question'],
          properties: { order_id: id, question: { type: 'string', minLength: 1, maxLength: 1000 } },
        }),
        responses: {
          '200': jsonResponse('Authoritative answer with AI-assisted focus or deterministic fallback', {
            type: 'object', required: ['order_id', 'answer', 'delay_reason', 'source', 'tools_used'],
            properties: {
              order_id: id, answer: { type: 'string' }, delay_reason: delayReason,
              source: { type: 'string', enum: ['ai', 'fallback'] },
              tools_used: {
                type: 'array', uniqueItems: true,
                items: { type: 'string', enum: ['get_order_status', 'get_order_tracking', 'get_delay_reason'] },
              },
            },
          }),
          '400': invalidInput, '401': unauthorized, '403': forbidden, '404': missingOrder,
        },
      },
    },
    '/api/admin/orders/{id}/delay': {
      get: {
        summary: 'Read deterministic delay classification and evidence as an admin',
        security: bearer, parameters: [orderId],
        responses: {
          '200': jsonResponse('Current delay classification from authoritative evidence', {
            type: 'object', required: ['order_id', 'delay_reason', 'evidence'],
            properties: {
              order_id: id,
              delay_reason: delayReason,
              evidence: {
                type: 'object', required: Object.keys(delayEvidenceProperties), properties: delayEvidenceProperties,
              },
            },
          }),
          '400': invalidInput, '401': unauthorized, '403': forbidden, '404': missingOrder,
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order as a customer',
        security: bearer,
        parameters: [{
          name: 'Idempotency-Key', in: 'header', required: true,
          description: 'Customer-scoped key. Use visible ASCII without commas.',
          schema: { type: 'string', minLength: 1, maxLength: 128 },
        }],
        requestBody: jsonBody({
          type: 'object', additionalProperties: false,
          required: ['restaurant_id', 'items', 'delivery_location'],
          properties: { restaurant_id: id, items, delivery_location: coordinates },
        }),
        responses: {
          '201': jsonResponse('Order created', summary),
          '200': jsonResponse('Current order summary returned for an equivalent retry', summary),
          '400': invalidInput, '401': unauthorized, '403': forbidden,
          '404': { description: 'Restaurant not found' },
          '409': { description: 'Idempotency key already used with a different request' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Read an order as an owner, assigned rider or admin',
        security: bearer, parameters: [orderId],
        responses: {
          '200': jsonResponse('Order details', details),
          '400': invalidInput, '401': unauthorized, '403': forbidden, '404': missingOrder,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Stream authoritative tracking snapshots as the owning customer',
        description: 'The named events are snapshot, status, assignment and location. Each data field is a JSON tracking snapshot. Comment heartbeats keep the connection alive. Terminal orders send their final state and close. Reconnect for a current snapshot.',
        security: bearer,
        parameters: [orderId],
        responses: {
          '200': {
            description: 'Server-sent tracking events',
            headers: {
              'Cache-Control': { schema: { type: 'string', example: 'no-cache, no-transform' } },
              'X-Accel-Buffering': { schema: { type: 'string', example: 'no' } },
            },
            content: {
              'text/event-stream': {
                schema: { type: 'string' },
                example: 'event: snapshot\ndata: {"order_id":"00000000-0000-4000-a000-000000000001","status":"READY","payment_status":"PAID","dispatch_status":"UNASSIGNED","rider_id":null,"rider_location":null,"rider_online":null,"eta_seconds":null,"estimated_arrival_at":null,"expected_arrival_at":null,"updated_at":"2026-01-01T00:00:00.000Z"}\n\n',
              },
            },
          },
          '400': invalidInput, '401': unauthorized, '403': forbidden, '404': missingOrder,
          '503': { description: 'Tracking is shutting down' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Advance an order through an authorized transition',
        security: bearer, parameters: [orderId],
        requestBody: jsonBody({
          type: 'object', additionalProperties: false, required: ['status'], properties: { status: orderStatus },
        }),
        responses: {
          '200': jsonResponse('Updated order', details),
          '400': invalidInput, '401': unauthorized, '403': forbidden, '404': missingOrder,
          '409': { description: 'Illegal transition or unmet prerequisite' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Record a signed successful payment',
        parameters: [{
          name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' },
          description: 't=<unix_seconds>,v1=<hex_hmac_sha256>. Sign the timestamp text, a period, and the raw body bytes.',
        }],
        requestBody: jsonBody({
          type: 'object', additionalProperties: false, required: ['id', 'type', 'data'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 255 },
            type: { type: 'string', enum: ['payment.succeeded'] },
            data: {
              type: 'object', additionalProperties: false, required: ['order_id', 'amount'],
              properties: { order_id: id, amount: money },
            },
          },
        }),
        responses: {
          '200': jsonResponse('Payment recorded', {
            type: 'object', required: ['received'], properties: { received: { type: 'boolean', enum: [true] } },
          }),
          '400': { description: 'Invalid request input or amount mismatch' },
          '401': { description: 'Invalid payment signature' },
          '404': missingOrder,
          '409': { description: 'Duplicate event ID or order already paid' },
          '503': { description: 'Webhook signing secret is not configured' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Provision evaluator actors',
        description: 'Public only while EVAL_ACTORS_ENABLED is true. The combined actor count must be positive and within the configured limit.',
        requestBody: jsonBody({
          type: 'object',
          additionalProperties: false,
          required: ['riders', 'restaurants', 'customers', 'near', 'rider_capacity'],
          properties: {
            riders: { type: 'integer', minimum: 0 },
            restaurants: { type: 'integer', minimum: 0 },
            customers: { type: 'integer', minimum: 0 },
            near: {
              type: 'object',
              required: ['lat', 'lng'],
              additionalProperties: false,
              properties: {
                lat: { type: 'number', minimum: -85.05112878, maximum: 85.05112878 },
                lng: { type: 'number', minimum: -180, maximum: 180 },
              },
            },
            rider_capacity: { type: 'integer', minimum: 1 },
          },
        }),
        responses: {
          '201': jsonResponse('Actors provisioned', {
            type: 'object',
            additionalProperties: false,
            required: ['riders', 'restaurants', 'customers'],
            properties: {
              riders: {
                type: 'array',
                items: {
                  ...actor,
                  required: [...actor.required, 'capacity'],
                  properties: { ...actor.properties, capacity: { type: 'integer' } },
                },
              },
              restaurants: { type: 'array', items: actor },
              customers: { type: 'array', items: actor },
            },
          }),
          '400': invalidInput,
          '404': { description: 'Evaluator provisioning disabled' },
          '503': { description: 'Actor provisioning unavailable' },
        },
      },
    },
  },
};
