// Running and watching a bulk operation.
//
// The status query is `bulkOperation(id:)`, not `currentBulkOperation`: from
// 2026-01 the first replaced the second, and from the same version an app may
// have up to five bulk queries in flight per shop - so "the current one" is no
// longer a meaningful question (DECISIONS S-22).

export const BULK_OPERATION_RUN_QUERY = `
mutation bulkOperationRunQuery($query: String!) {
  bulkOperationRunQuery(query: $query) {
    bulkOperation {
      id
      status
      createdAt
    }
    userErrors {
      field
      message
    }
  }
}`.trim();

// objectCount counts every node in the file, variants included; rootObjectCount
// counts products alone. The second is the one that may be compared with
// productsCount before anything is deleted (D-044).
export const BULK_OPERATION_STATUS = `
query bulkOperationStatus($id: ID!) {
  bulkOperation(id: $id) {
    id
    status
    errorCode
    createdAt
    completedAt
    objectCount
    rootObjectCount
    fileSize
    url
    partialDataUrl
    type
  }
}`.trim();

export const BULK_OPERATION_CANCEL = `
mutation bulkOperationCancel($id: ID!) {
  bulkOperationCancel(id: $id) {
    bulkOperation {
      id
      status
    }
    userErrors {
      field
      message
    }
  }
}`.trim();

export const BULK_STATUS = Object.freeze({
  CREATED: 'CREATED',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  CANCELING: 'CANCELING',
  CANCELED: 'CANCELED',
});

export const BULK_TERMINAL_STATUSES = Object.freeze([
  BULK_STATUS.COMPLETED,
  BULK_STATUS.FAILED,
  BULK_STATUS.CANCELED,
]);
