// The app narrows the driver's API to its local AuthPool contract in pool.ts.
declare module "pg" {
  const driver: unknown;
  export default driver;
}
