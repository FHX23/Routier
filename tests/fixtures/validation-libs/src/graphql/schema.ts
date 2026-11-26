// const commentedOut = gql`type Query { ghostFromComment: String }`;
/*
  const blockCommented = gql`
    type Mutation {
      ghostMutation: Boolean
    }
  `;
*/

export const typeDefs = `
  type Query {
    activeServiceStatus: String!
  }
`;

export const dynamicDefs = gql`
  type Query {
    ${'dynamicField'}: String
  }
`;
