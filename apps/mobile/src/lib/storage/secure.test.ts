import * as SecureStore from 'expo-secure-store';
import { SECURE_KEYS, secureStore } from './secure';

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

const native = jest.mocked(SecureStore);
const OPTIONS = { keychainAccessible: 'this-device-only' };

describe('secureStore', () => {
  it('saves a value for this device only, so a backup never carries it to another phone', async () => {
    await secureStore.set(SECURE_KEYS.refreshToken, 'token');
    expect(native.setItemAsync).toHaveBeenCalledWith('auth.refresh_token', 'token', OPTIONS);
  });

  it('reads a value back', async () => {
    native.getItemAsync.mockResolvedValueOnce('token');
    await expect(secureStore.get(SECURE_KEYS.refreshToken)).resolves.toBe('token');
  });

  it('answers null when the secure store cannot be read, which the app treats as signed out', async () => {
    native.getItemAsync.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(secureStore.get(SECURE_KEYS.refreshToken)).resolves.toBeNull();
  });

  it('does not hide a failed save', async () => {
    native.setItemAsync.mockRejectedValueOnce(new Error('no space'));
    await expect(secureStore.set(SECURE_KEYS.refreshToken, 'token')).rejects.toThrow('no space');
  });

  it('removes one value', async () => {
    await secureStore.remove(SECURE_KEYS.deviceId);
    expect(native.deleteItemAsync).toHaveBeenCalledWith('device.id', OPTIONS);
  });

  it('sign-out deletes the refresh token and keeps the device identifier', async () => {
    await secureStore.clearForSignOut();
    expect(native.deleteItemAsync).toHaveBeenCalledTimes(1);
    expect(native.deleteItemAsync).toHaveBeenCalledWith('auth.refresh_token', OPTIONS);
  });
});
