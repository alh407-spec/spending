# Spending

A spending tracker that runs on an iPhone from the Home Screen and works without internet.

The files here are the app only. Records are kept on the phone (IndexedDB) and are never sent anywhere.

After changing any file, raise `VERSION` in `sw.js` so installed copies pick up the update.
Keep the web address the same: records belong to the address the app was installed from.
