declare module "*.mjs" {
  export const createDecider: (...args: any[]) => any;
  export const decide: (...args: any[]) => any;
  export const policy: (...args: any[]) => any;
  export const digest: (...args: any[]) => any;
  export const toolAdmission: (...args: any[]) => any;
}
