from bullmq import UnrecoverableError


class UnparseableDocumentError(UnrecoverableError):
    """
    The document itself cannot be parsed (corrupt, password-protected, unsupported),
    so retrying is pointless. The message is stored as the ingestion's
    `error_message`: say what is wrong and leave out server paths.
    """
