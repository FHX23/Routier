const isAdmin = ({ req }: { req: { user?: { role?: string } } }) => req.user?.role === 'admin';

const Articles = {
  slug: 'articles',
  access: {
    read: () => true,
    create: isAdmin,
    update: isAdmin,
    delete: isAdmin,
  },
  fields: [
    { name: 'title', type: 'text', required: true },
    { name: 'email', type: 'email', required: false },
    { name: 'views', type: 'number', min: 0, max: 1000 },
    { name: 'published', type: 'checkbox' },
    { name: 'publishedAt', type: 'date' },
    {
      name: 'status',
      type: 'select',
      options: [
        { label: 'Draft', value: 'draft' },
        { label: 'Published', value: 'published' },
      ],
      required: true,
    },
    { name: 'categories', type: 'relationship', relationTo: 'categories', hasMany: true },
    { name: 'body', type: 'richText', required: true },
    {
      name: 'seo',
      type: 'group',
      fields: [{ name: 'metaTitle', type: 'text' }],
    },
    {
      name: 'items',
      type: 'array',
      fields: [{ name: 'label', type: 'text', required: true }],
    },
    {
      type: 'row',
      fields: [{ name: 'authorName', type: 'text' }],
    },
    {
      type: 'tabs',
      tabs: [{ label: 'Extra', fields: [{ name: 'notes', type: 'textarea' }] }],
    },
  ],
};

export default Articles;
