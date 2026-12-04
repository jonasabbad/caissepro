import { http } from './http';

/** Sellers and their logins (server routes/sellers.ts). Account actions are the owner's only. */
export const sellersApi = {
  async list(params) {
    return (await http.get('/sellers', { params })).data.data;
  },
  async get(id, params) {
    return (await http.get(`/sellers/${id}`, { params })).data.data;
  },
  async permissionModel() {
    return (await http.get('/sellers/permission-model')).data.data;
  },
  async create(payload) {
    return (await http.post('/sellers', payload)).data.data.seller;
  },
  async update(id, payload) {
    return (await http.put(`/sellers/${id}`, payload)).data.data.seller;
  },
  async createAccount(id, payload) {
    return (await http.post(`/sellers/${id}/account`, payload)).data.data.seller;
  },
  async changeEmail(id, email) {
    return (await http.put(`/sellers/${id}/email`, { email })).data.data.seller;
  },
  async changePassword(id, password) {
    return (await http.put(`/sellers/${id}/password`, { password })).data.data.seller;
  },
  async setStatus(id, isActive) {
    return (await http.put(`/sellers/${id}/status`, { isActive })).data.data.seller;
  },
  async setPermissions(id, permissions) {
    return (await http.put(`/sellers/${id}/permissions`, { permissions })).data.data.seller;
  },
  async remove(id) {
    return (await http.delete(`/sellers/${id}`)).data.data;
  },
};

/** A readable random password for a new account (the owner hands it over; the seller can change it). */
export function generatePassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = new Uint32Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}
