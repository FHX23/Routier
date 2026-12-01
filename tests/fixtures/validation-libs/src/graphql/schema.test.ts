export const mockDefs = `
  type Query {
    ghostFromUnitTest: String
  }
`;

const testGql = gql`
  type Query {
    anotherGhostFromTest: String
  }
`;
