// A script for the import form, added to full pages next to phpMyAdmin's own scripts so that the ported markup stays unchanged.
import { FILE_LAST_FIELD } from './request-form.ts';

/**
 * Moves the file to the end of the form, so that the Worker knows all options before it and can import it while it is uploaded.
 * Files over the limit are refused here, because Cloudflare would answer them with an error page of its own.
 */
export const UPLOAD_SCRIPT = `<script>
document.addEventListener('formdata', function (event) {
  var file = event.target.id === 'import_file_form' ? event.formData.get('import_file') : null;
  if (file instanceof File) {
    event.formData.delete('import_file');
    event.formData.append('${FILE_LAST_FIELD}', '1');
    event.formData.append('import_file', file);
  }
});
document.addEventListener('click', function (event) {
  var form = event.target.id === 'buttonGo' ? event.target.form : null;
  var file = form && form.id === 'import_file_form' ? form.elements.import_file.files[0] : undefined;
  if (file && file.size > Number(form.elements.MAX_FILE_SIZE.value)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    Functions.ajaxShowMessage('This file is too large to upload. Compress it with gzip or split it into smaller files.', false, 'error');
  }
}, true);
</script>`;
