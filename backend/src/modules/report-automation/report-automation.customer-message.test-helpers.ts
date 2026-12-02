// Test helper only. The page always sends the review token its preview returned; tests that are not about the review step get that token here, taken from the template as it is at that moment.
// Tests ABOUT the review step use CustomerMessageService itself and pass the token explicitly.
import { prisma } from "../../lib/prisma.js";
import type { AuthUser } from "../../middlewares/auth.js";
import { CustomerMessageService, type CreateBatchInput, type CustomerMessageDeps } from "./report-automation.customer-message.service.js";
import { reviewTokenOf } from "./report-automation.customer-message.review.js";

export class ReviewedCustomerMessageService extends CustomerMessageService {
  private readonly reviewDb: NonNullable<CustomerMessageDeps["db"]>;
  private readonly tokens = new Map<string, string>();

  constructor(deps: CustomerMessageDeps = {}) {
    super(deps);
    this.reviewDb = deps.db ?? prisma;
  }

  override async create(user: AuthUser, input: Omit<CreateBatchInput, "reviewToken"> & { reviewToken?: string }) {
    // a repeat of the same request key quotes the same token, exactly as the page does
    let token = input.reviewToken ?? this.tokens.get(input.idempotencyKey);
    if (!token) {
      const row = /^[0-9a-f-]{36}$/i.test(input.templateId) ? await this.reviewDb.whatsAppTemplate.findUnique({ where: { id: input.templateId } }) : null;
      token = row ? reviewTokenOf(row) : "0".repeat(64);
      this.tokens.set(input.idempotencyKey, token);
    }
    return super.create(user, { ...input, reviewToken: token });
  }
}
