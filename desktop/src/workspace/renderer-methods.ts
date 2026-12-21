import methods from '../../../backend/contracts/desktop/v1/methods.json' with { type: 'json' };

// Main and preload must expose the same public surface. Private methods are
// called only by native handlers after validating the frame and user choice.
type Public = Exclude<keyof typeof methods, `private.${string}`>;
export const rendererMethods = Object.freeze(
  Object.keys(methods).filter((method): method is Public => !method.startsWith('private.')),
);
