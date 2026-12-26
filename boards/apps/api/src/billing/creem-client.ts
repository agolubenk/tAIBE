import { Creem } from "creem";
import { RequestTimeoutError } from "creem/models/errors";
import { HTTPException } from "hono/http-exception";
import { creemApiKey } from "./config";

export const CREEM_REQUEST_TIMEOUT_MS = 10_000;

function creemClient() {
  return new Creem({
    apiKey: creemApiKey(),
    server: process.env.CREEM_TEST_MODE === "true" ? "test" : "prod",
    timeoutMs: CREEM_REQUEST_TIMEOUT_MS,
  });
}

export async function createCheckoutSession(input: {
  productId: string;
  units: number;
  successUrl: string;
  requestId: string;
  customerEmail: string;
  metadata: Record<string, string>;
}) {
  try {
    const checkout = await creemClient().checkouts.create({
      productId: input.productId,
      units: input.units,
      successUrl: input.successUrl,
      requestId: input.requestId,
      customer: { email: input.customerEmail },
      metadata: input.metadata,
    });

    if (!checkout.checkoutUrl) {
      throw new Error("Checkout session has no URL");
    }
    return { checkoutUrl: checkout.checkoutUrl };
  } catch (error) {
    console.error("Creem checkout creation failed:", error);
    throw new HTTPException(502, {
      message: "Billing provider request failed",
    });
  }
}

// A stale stored product id still resolves on a single-item subscription,
// which is the shape Kaneo sells. Guessing among several items would bill
// the wrong product, so that case has to be repaired by hand.
function selectSubscriptionItem<T extends { productId?: string | undefined }>(
  items: T[],
  productId: string,
) {
  return (
    items.find((entry) => entry.productId === productId) ??
    (items.length === 1 ? items[0] : undefined)
  );
}

export async function updateSubscriptionSeats(input: {
  subscriptionId: string;
  productId: string;
  units: number;
}) {
  const client = creemClient();

  const subscription = await client.subscriptions.get(input.subscriptionId);
  const item = selectSubscriptionItem(
    subscription.items ?? [],
    input.productId,
  );

  if (!item) {
    throw new Error(
      `Creem subscription ${input.subscriptionId} has no item for product ${input.productId}`,
    );
  }

  // Creem creates an additional item when the item id is omitted, and rejects
  // the duplicate product with a 403, so the existing item id must be sent.
  try {
    await client.subscriptions.update(input.subscriptionId, {
      items: [{ id: item.id, units: input.units }],
      updateBehavior: "proration-charge",
    });
  } catch (error) {
    // The update may have landed on Creem's side before our deadline fired.
    // Read the subscription back so the local seat count follows the provider.
    if (
      !(error instanceof RequestTimeoutError) ||
      !(await seatsAlreadyApplied(client, input, item.id))
    ) {
      throw error;
    }
  }
}

async function seatsAlreadyApplied(
  client: Creem,
  input: { subscriptionId: string; units: number },
  itemId: string,
) {
  try {
    const latest = await client.subscriptions.get(input.subscriptionId);
    const item = (latest.items ?? []).find((entry) => entry.id === itemId);
    return item?.units === input.units;
  } catch {
    return false;
  }
}

export async function createCustomerPortalLink(customerId: string) {
  try {
    const links = await creemClient().customers.generateBillingLinks({
      customerId,
    });
    return { portalUrl: links.customerPortalLink };
  } catch (error) {
    console.error("Creem portal link creation failed:", error);
    throw new HTTPException(502, {
      message: "Billing provider request failed",
    });
  }
}
