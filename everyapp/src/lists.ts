// Expense types, vendors and the Strinteg rules. The lists and the checking logic are the
// same files the web page uses (../data, ../public/logic.js), so there is one copy of each.
import "../../public/logic.js";
import EXP_TXT from "../../data/expense_list.txt?raw";
import VEN_TXT from "../../data/vendor_list.txt?raw";

// logic.js is a browser/Node script; in a Worker it sets self.ReceiptLogic.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const L = (globalThis as any).ReceiptLogic;
if (!L) throw new Error("logic.js did not load");

export const EXP = L.parseExp(EXP_TXT);
export const VEN = L.parseVen(VEN_TXT);
const logic = L.make(EXP, VEN);
export { EXP_TXT, VEN_TXT };
export const SPREAD: string = L.SPREAD;
export const r2: (n: number) => number = L.r2;
export const money: (n: number | null | undefined) => string = L.money;

export type Receipt = Row;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export const isDirect: (cat: string) => boolean = logic.isDirect;
export const findVendor: (name: string | null | undefined) => { name: string } | null = logic.findVendor;
export const matchCategory: (cat: string | null | undefined) => string | null = logic.matchCategory;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const normalize: (raw: any) => any = logic.normalize;
export const checks: (rec: Row) => [string, string][] = logic.checks;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const allocate: (R: any) => any[] = logic.allocate;

export const PURPOSES: [string, string, string][] = [
  ["project", "Project work (direct cost)", 'Field or travel costs for a billable project. Use the "(Direct)" expense types and the project number.'],
  ["training", "Training or conference", 'Use the 35xx "TRE" types (lodging, lodging tax, meals, airfare incl. baggage, rental car, mileage, other transportation, registration fees).'],
  ["bd", "Business development", 'Use the 33xx "BSD" types. These need management approval before the cost is incurred.'],
  ["mgmt", "Management", 'Use the 32xx "M" types. These need management approval before the cost is incurred.'],
  ["office", "Office / internal travel", 'Use the 3010-3014 "Office" types (internal management travel).'],
  ["general", "General overhead (not travel)", "Non-project purchases: 3062 Supplies, 3022 Supplies - Computer, 3021 Telephone, 3131 Employee Professional Registration, 3026 Computer Software and Support, 3020 shipping, 3060 printing, 3015 Vehicle Fleet, etc."],
];
export const purpose = (id: string) => PURPOSES.find((p) => p[0] === id) || PURPOSES[0]!;

export const RULES = `Strinteg expense rules:
- Alcohol goes on its own line (kind "alcohol") with category "7000 Accounting Department to Update". Never fold alcohol into a meal.
- Lodging: room charges go to the lodging type; taxes, occupancy and tourism fees go to the matching lodging-tax type. Room-service or restaurant charges on a hotel folio go to meals. Parking on a folio goes to parking / other transportation.
- Tips go to the same category as the meal they belong to.
- Sales tax, shipping or environmental fees on a store receipt whose items fall in MORE THAN ONE category get category "${L.SPREAD}" (they are split across the items by amount). If every item is in one category, give tax and fees that category.
- Baggage fees: "Baggage Fees (Direct)" for project travel; for training travel they go with "3510 TRE - Airfare".
- Fuel for a rental car goes to "Rental Car Gas (Direct)" on project travel; fuel for a company or personal vehicle is "Gas (Direct)".
- Phone bills: "3021 Telephone"; only $100 per month is claimable.
- Computer items (drives, cables, adapters, toner, mice) go to "3022 Supplies - Computer" unless bought for a specific project, in which case "Field Supplies (Direct)".
- Vehicle outfitting over $2,500 goes to "7000 Accounting Department to Update".
- If no category fits, use "7000 Accounting Department to Update" with low confidence and say why.
- Payments, change due, card authorizations, loyalty points and "you saved" lines are NOT line items.`;
