const Posts = {
  slug: 'posts',
  fields: [
    { name: 'headline', type: 'text', required: true },
  ],
  endpoints: [
    { path: '/publish', method: 'post', handler: async () => ({ ok: true }) },
  ],
};

const SiteSettings = {
  slug: 'site-settings',
  fields: [
    { name: 'title', type: 'text' },
  ],
};

export default buildConfig({
  collections: [Posts],
  globals: [SiteSettings],
  endpoints: [
    { path: '/checkout-intent', method: 'post', handler: async () => ({ ok: true }) },
    { path: '/catalog', method: 'get', handler: async () => ({ items: [] }) },
  ],
});
