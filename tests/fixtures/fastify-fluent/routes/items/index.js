const schema = require('./schema');

async function itemsRoutes(server, options) {
  server.route({
    method: 'POST',
    path: options.prefix + 'items',
    onRequest: [server.authenticate],
    schema: schema.create,
    handler: async (req) => ({ item: req.body.item }),
  });

  server.route({
    method: 'GET',
    path: options.prefix + 'items',
    onRequest: [server.authenticate_optional],
    schema: schema.list,
    handler: async () => ({ items: [] }),
  });
}

module.exports = itemsRoutes;
