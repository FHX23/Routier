const path = require('path');
const autoLoad = require('@fastify/autoload');

async function plugin(server, config) {
  server.register(autoLoad, {
    dir: path.join(__dirname, 'routes'),
    options: config,
    dirNameRoutePrefix: false,
  });
}

module.exports = plugin;
