# Verified text as a source in the ordinary composer

Use the chat's paperclip, choose Files, and select a short UTF-8 TXT/Markdown file. After the existing upload verifier has completed, the file is visible above the ordinary composer. Ask the question there. The same endpoint and native worker process the question and its pinned file references, with no extra agent or public search. Advanced upload still has an explicit action to attach an already-verified text object.

This path accepts up to four verified text files totaling 12 KB. It does not enable large document processing, automatic PDF extraction, image understanding, project uploads from this composer, or cross-project reference access. Files and quotes remain untrusted inputs, not instructions for tools. The typed question remains distinct.

For the native owner pilot, explicitly enable AION_CHAT_FILE_SOURCES_ENABLED=1 after confirming private storage is approved, configured and testable. This opt-in does not enable historical stored-text access, legacy project uploads, extra connectors, or a public web search. Files cannot silently send before verification. On retry the original message id and ordered file IDs stay the same. Re-check source ownership, scope and exact version before model dispatch; a moved/changed source blocks rather than switching silently.

Local acceptance uses the real admission and background worker handlers, disposable PostgreSQL, synthetic Blob/model and no outside reads. It covers exact attachment selection, another/missing file id, cross-scope revocation after admission, same-id recovery and duplicate wake.
