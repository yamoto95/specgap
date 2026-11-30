import type { Order } from "./types.ts";

export const format = {
  price(cents: number): string {
    return `$${(cents / 100).toFixed(2)}`;
  },

  /** The label printed for an order: customer name, street, postcode and city, order number. */
  label(order: Order): string {
    const { name } = order.customer;
    return [name, order.address.line1, `${order.address.postcode} ${order.address.city}`, `Order #${order.id}`].join("\n");
  },
};
