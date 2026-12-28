import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import {
  NoOpCache,
  ProductRatingSummarySchema,
  ProductReviewPaginatedResultSchema,
  ProductReviewSchema,
  createInitialRequestContext,
} from '@reactionary/core';
import { LipscoreProductReviewsCapability } from '../capabilities/product-reviews.capability.js';
import { LipscoreProductReviewsFactory } from '../factories/product-reviews/product-reviews.factory.js';
import { LipscoreClient } from '../core/client.js';
import type { LipscoreConfiguration } from '../schema/configuration.schema.js';

const config: LipscoreConfiguration = {
  apiKey: 'test-key',
  apiSecret: 'test-secret',
  apiUrl: 'https://api.lipscore.test',
};

// A review as GET /products/{id}/reviews answers it for a review that was not
// imported from another system: `imported_at` is null.
const review = {
  id: 9268269,
  created_at: '2026-08-31T09:39:56Z',
  votes_up: 0,
  votes_down: 0,
  purchase_date: '2026-08-09T15:27:52Z',
  imported_at: null,
  text: 'Nice towels',
  translated_text: null,
  feedback_origin: 'email',
  rating: 5,
  testimonial: true,
  lang: 'fi',
  images: [],
  review_reply: null,
  product: { internal_id: '416892001' },
  attributes: [],
};

function createCapability() {
  const context = createInitialRequestContext();
  return new LipscoreProductReviewsCapability(
    new NoOpCache(),
    context,
    config,
    new LipscoreClient(config, context),
    new LipscoreProductReviewsFactory(
      ProductRatingSummarySchema,
      ProductReviewSchema,
      ProductReviewPaginatedResultSchema,
    ),
  );
}

describe('LipscoreProductReviewsCapability (offline)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('findReviews — reads a review whose imported_at is null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        Response.json(
          url.includes('/reviews')
            ? [review]
            : [{ id: 42, internal_id: '416892001', review_count: 1 }],
        ),
      ),
    );

    const result = await createCapability().findReviews({
      product: { key: '416892001' },
      paginationOptions: { pageSize: 10, pageNumber: 1 },
    });

    assert(result.success, `Expected success, got: ${JSON.stringify(result)}`);
    expect(result.value.items).toHaveLength(1);
    expect(result.value.items[0].identifier.key).toBe('9268269');
    expect(result.value.items[0].rating).toBe(5);
  });
});
