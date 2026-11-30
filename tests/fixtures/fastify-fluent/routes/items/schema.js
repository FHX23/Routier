const S = require('fluent-json-schema');

const Item = S.object()
  .prop('title', S.string().required())
  .prop('tags', S.array().items(S.string()));

const create = {
  body: S.object()
    .id('http://api/items')
    .title('Create Item')
    .prop('item', Item)
    .required(['item']),
  querystring: S.object().prop('limit', S.number()),
  response: {
    200: S.object().prop('item', Item),
  },
};

const list = {
  querystring: S.object().prop('page', S.integer()),
  response: {
    200: S.object().prop('items', S.array().items(Item)),
  },
};

module.exports = { create, list };
