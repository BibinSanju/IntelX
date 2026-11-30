import { useRef, useState, type FormEvent, type ChangeEvent } from 'react';
import axios from 'axios';
import { AlertCircle, ArrowRight, CheckCircle2, FileText, ImagePlus, Loader2, UploadCloud } from 'lucide-react';
import { Link } from 'react-router-dom';
import { API_BASE } from '../config';
import './FacultyIngest.css';

type InputMode = 'text' | 'screenshots';

const MAX_FILES = 3;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function splitTags(value: string): string[] {
  return [...new Set(value.split(/[\n,;]+/).map(item => item.trim()).filter(Boolean))].slice(0, 15);
}

function splitHints(value: string): string[] {
  return [...new Set(value.split('\n').map(item => item.trim()).filter(Boolean))].slice(0, 12);
}

function responseError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    return error.response?.data?.error || error.message || 'The question could not be submitted.';
  }
  return error instanceof Error ? error.message : 'The question could not be submitted.';
}

export default function FacultyIngest() {
  const [mode, setMode] = useState<InputMode>('text');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [company, setCompany] = useState('');
  const [interviewRound, setInterviewRound] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [tags, setTags] = useState('');
  const [hints, setHints] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [questionId, setQuestionId] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const resetForm = () => {
    setTitle('');
    setDescription('');
    setNotes('');
    setCompany('');
    setInterviewRound('');
    setSourceUrl('');
    setTags('');
    setHints('');
    setFiles([]);
    setError('');
    setQuestionId('');
    if (fileInput.current) fileInput.current.value = '';
  };

  const handleFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files || []);
    setError('');
    if (selected.length > MAX_FILES) {
      setFiles([]);
      setError(`Choose up to ${MAX_FILES} screenshots for one question.`);
      event.target.value = '';
      return;
    }
    if (selected.some(file => !ACCEPTED_TYPES.has(file.type))) {
      setFiles([]);
      setError('Screenshots must be PNG, JPEG, or WebP images.');
      event.target.value = '';
      return;
    }
    if (selected.some(file => file.size <= 0 || file.size > MAX_FILE_BYTES)) {
      setFiles([]);
      setError('Each screenshot must be no larger than 4 MB.');
      event.target.value = '';
      return;
    }
    if (selected.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_BYTES) {
      setFiles([]);
      setError('The screenshots together must be no larger than 8 MB.');
      event.target.value = '';
      return;
    }
    setFiles(selected);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setIsSubmitting(true);
    try {
      let response;
      if (mode === 'text') {
        response = await axios.post(`${API_BASE}/api/ingest/text`, {
          title,
          description,
          notes,
          company,
          interview_round: interviewRound,
          source_url: sourceUrl,
          tags: splitTags(tags),
          hints: splitHints(hints),
          content_type: 'auto',
        });
      } else {
        if (!files.length) {
          setError('Add at least one screenshot.');
          return;
        }
        const form = new FormData();
        files.forEach(file => form.append('screenshots', file));
        form.append('title', title);
        form.append('notes', notes);
        form.append('company', company);
        form.append('interview_round', interviewRound);
        form.append('source_url', sourceUrl);
        form.append('tags', splitTags(tags).join(', '));
        form.append('hints', splitHints(hints).join('\n'));
        response = await axios.post(`${API_BASE}/api/ingest/screenshots`, form);
      }
      setQuestionId(response.data.questionId);
    } catch (submitError) {
      setError(responseError(submitError));
    } finally {
      setIsSubmitting(false);
    }
  };

  if (questionId) {
    return (
      <main className="faculty-ingest-page">
        <section className="faculty-ingest-card faculty-ingest-success" role="status">
          <CheckCircle2 size={32} aria-hidden="true" />
          <h1>Question queued for review</h1>
          <p>The question has entered the Groq curation and staging pipeline.</p>
          <p className="faculty-ingest-id">Reference: <code>{questionId}</code></p>
          <div className="faculty-ingest-success-actions">
            <Link className="faculty-ingest-primary" to="/staging">Open faculty staging <ArrowRight size={16} /></Link>
            <button className="faculty-ingest-secondary" type="button" onClick={resetForm}>Submit another</button>
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="faculty-ingest-page">
      <header className="faculty-ingest-heading">
        <span className="faculty-ingest-eyebrow">FACULTY QUESTION INTAKE</span>
        <h1>Submit interview evidence</h1>
        <p>Describe a question or upload screenshots. Groq extracts and prepares it for faculty review.</p>
      </header>

      <section className="faculty-ingest-card">
        <div className="faculty-ingest-tabs" role="tablist" aria-label="Evidence type">
          <button type="button" role="tab" aria-selected={mode === 'text'} className={mode === 'text' ? 'active' : ''} onClick={() => { setMode('text'); setError(''); }}>
            <FileText size={17} /> Text description
          </button>
          <button type="button" role="tab" aria-selected={mode === 'screenshots'} className={mode === 'screenshots' ? 'active' : ''} onClick={() => { setMode('screenshots'); setError(''); }}>
            <ImagePlus size={17} /> Screenshots
          </button>
        </div>

        {error && <div className="faculty-ingest-error" role="alert"><AlertCircle size={17} />{error}</div>}

        <form className="faculty-ingest-form" onSubmit={handleSubmit}>
          <label>
            <span>Question title <small>Optional</small></span>
            <input value={title} onChange={event => setTitle(event.target.value)} maxLength={300} placeholder="e.g. Find the shortest path in a weighted graph" />
          </label>

          {mode === 'text' && (
            <label>
              <span>Description <strong>*</strong></span>
              <textarea required rows={7} value={description} onChange={event => setDescription(event.target.value)} maxLength={45000} placeholder="Write the question as the student remembers it. Include constraints, examples, and any code that was shown." />
              <small className="faculty-ingest-count">{description.length.toLocaleString()} / 45,000 characters</small>
            </label>
          )}

          {mode === 'screenshots' && (
            <div className="faculty-ingest-upload">
              <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={handleFiles} />
              <div className="faculty-ingest-dropzone" onClick={() => fileInput.current?.click()} role="button" tabIndex={0} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') fileInput.current?.click(); }}>
                <UploadCloud size={27} />
                <strong>Choose screenshots</strong>
                <span>PNG, JPEG, or WebP · up to 3 files · 4 MB each</span>
              </div>
              {files.length > 0 && (
                <ul className="faculty-ingest-file-list">
                  {files.map((file, index) => <li key={`${file.name}-${index}`}><ImagePlus size={15} /><span>{file.name}</span><small>{(file.size / 1024).toFixed(0)} KB</small></li>)}
                </ul>
              )}
              <small className="faculty-ingest-privacy">Images are processed for text extraction and then discarded; only the transcript is retained.</small>
            </div>
          )}

          <div className="faculty-ingest-grid">
            <label><span>Company <small>Optional</small></span><input value={company} onChange={event => setCompany(event.target.value)} maxLength={150} placeholder="Company or campus drive" /></label>
            <label><span>Interview round <small>Optional</small></span><input value={interviewRound} onChange={event => setInterviewRound(event.target.value)} maxLength={150} placeholder="Online assessment, round 2…" /></label>
          </div>

          <label><span>Source URL <small>Optional</small></span><input type="url" value={sourceUrl} onChange={event => setSourceUrl(event.target.value)} maxLength={2000} placeholder="https://…" /></label>
          <label><span>Topic tags <small>Optional · comma separated</small></span><input value={tags} onChange={event => setTags(event.target.value)} placeholder="graphs, shortest path, Dijkstra" /></label>
          <label><span>Hints <small>Optional · one per line</small></span><textarea rows={3} value={hints} onChange={event => setHints(event.target.value)} placeholder={'All edge weights were non-negative\nThe interviewer asked for O(n log n)'} /></label>
          <label><span>Faculty notes <small>Optional</small></span><textarea rows={3} value={notes} onChange={event => setNotes(event.target.value)} maxLength={4000} placeholder="Context that may help reviewers interpret the question." /></label>

          <button className="faculty-ingest-primary faculty-ingest-submit" type="submit" disabled={isSubmitting || (mode === 'text' && !description.trim()) || (mode === 'screenshots' && files.length === 0)}>
            {isSubmitting ? <><Loader2 size={17} className="faculty-ingest-spin" />Submitting…</> : <><UploadCloud size={17} />Submit for curation</>}
          </button>
        </form>
      </section>
    </main>
  );
}
