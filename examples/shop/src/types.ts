export type Category = "mugs" | "prints" | "stationery";

export interface Product {
  sku: string;
  name: string;
  category: Category;
  priceCents: number;
}

export interface Address {
  line1: string;
  city: string;
  postcode: string;
}

export interface LineItem {
  sku: string;
  qty: number;
}

export interface Order {
  id: number;
  customer: { name: string; email: string };
  fulfillment: "ship" | "pickup";
  address: Address;
  items: LineItem[];
}

export interface Cart {
  items: LineItem[];
  promo?: string;
}
