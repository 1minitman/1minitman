import { describe, expect, test } from 'bun:test';
import { LivenessVendorUnavailableError, placeholderLivenessVendor } from './liveness-vendor';

// GAP-MOD06-23 (PLACEHOLDER): the stand-in pretends only in local and test, never elsewhere.
describe('the placeholder liveness vendor', () => {
  test('in local and test every deletion succeeds', async () => {
    for (const appEnv of ['local', 'test']) {
      const vendor = placeholderLivenessVendor(appEnv);
      expect(vendor.name).toBe('placeholder');
      await vendor.deleteTemplate({ vendor: 'aws_rekognition', templateRef: new Uint8Array([1]) });
      await vendor.deleteSessionVideo({ vendor: 'aws_rekognition', vendorSessionId: 's' });
    }
  });

  test('anywhere else every call throws, so nothing is recorded as deleted', async () => {
    for (const appEnv of ['staging', 'production', '']) {
      const vendor = placeholderLivenessVendor(appEnv);
      await expect(
        vendor.deleteTemplate({ vendor: 'aws_rekognition', templateRef: new Uint8Array([1]) }),
      ).rejects.toBeInstanceOf(LivenessVendorUnavailableError);
      await expect(
        vendor.deleteSessionVideo({ vendor: 'aws_rekognition', vendorSessionId: 's' }),
      ).rejects.toThrow('the liveness vendor is not configured');
    }
  });
});
