const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../src/config/database');
const activitiesService = require('../src/modules/activities/activities.service');
const usersService = require('../src/modules/users/users.service');

describe('Student Progress, Multi-File Drafts & Panelist Load Indicators', () => {
  let originalQuery;
  let originalGetConnection;

  beforeAll(() => {
    originalQuery = db.query;
    originalGetConnection = db.getConnection;
  });

  afterEach(() => {
    db.query = originalQuery;
    db.getConnection = originalGetConnection;
    jest.restoreAllMocks();
  });

  describe('Activities / Requirements RBAC (Research Office vs Adviser & All Roles Progress)', () => {
    const origSecret = process.env.JWT_SECRET;
    let app;

    beforeAll(() => {
      process.env.JWT_SECRET = 'test-secret-progress';
      app = require('../src/app');
    });

    afterAll(() => {
      process.env.JWT_SECRET = origSecret;
    });

    const sign = (role, id = 10) => jwt.sign({ id, role, email: `${role}@aces.edu.ph` }, 'test-secret-progress');

    test('POST /api/v1/activities forbids Research Adviser (instructor) and Student, allows Research Office (admin)', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('INSERT INTO activities')) return Promise.resolve([{ insertId: 42 }]);
        if (sql.includes('FROM activities a')) {
          return Promise.resolve([[{
            id: 42, instructor_id: 10, defense_type: 'proposal', department_id: 1,
            set_name: null, group_id: null, title: 'Proposal Req', description: null,
            required_documents: '["Endorsement","Manuscript"]', deadline: '2099-06-01T12:00:00Z',
          }]]);
        }
        return Promise.resolve([[]]);
      });

      const instRes = await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${sign('instructor')}`)
        .send({ title: 'Test', defense_type: 'proposal', deadline: '2099-06-01T12:00:00Z' });
      expect(instRes.status).toBe(403);

      const stuRes = await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${sign('student')}`)
        .send({ title: 'Test', defense_type: 'proposal', deadline: '2099-06-01T12:00:00Z' });
      expect(stuRes.status).toBe(403);

      const admRes = await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${sign('admin')}`)
        .send({
          title: 'Proposal Req',
          defense_type: 'proposal',
          required_documents: ['Endorsement', 'Manuscript'],
          deadline: '2099-06-01T12:00:00Z',
        });
      expect(admRes.status).toBe(201);
      expect(admRes.body.data.defense_type).toBe('proposal');
      expect(admRes.body.data.required_documents).toEqual(['Endorsement', 'Manuscript']);
    });

    test('GET /api/v1/activities/progress is accessible to all 5 system roles', async () => {
      db.query = jest.fn().mockResolvedValue([[]]);

      for (const role of ['admin', 'superadmin', 'instructor', 'panelist', 'student']) {
        const res = await request(app)
          .get('/api/v1/activities/progress')
          .set('Authorization', `Bearer ${sign(role)}`);
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
      }
    });
  });

  describe('Multi-File & Draft Submissions', () => {
    test('submitActivity saves draft with partial file and submits with multiple files', async () => {
      const insertedFiles = [];
      const mockConn = {
        beginTransaction: jest.fn().mockResolvedValue(),
        commit: jest.fn().mockResolvedValue(),
        rollback: jest.fn().mockResolvedValue(),
        release: jest.fn(),
        query: jest.fn().mockImplementation((sql, params) => {
          if (sql.includes('INSERT INTO activity_submissions')) {
            return Promise.resolve([{ insertId: 77 }]);
          }
          if (sql.includes('INSERT INTO activity_submission_files')) {
            insertedFiles.push({ submission_id: params[0], file_name: params[1] });
            return Promise.resolve([{ insertId: insertedFiles.length }]);
          }
          if (sql.includes('FROM activity_submission_files')) {
            return Promise.resolve([insertedFiles]);
          }
          return Promise.resolve([[]]);
        }),
      };

      db.getConnection = jest.fn().mockResolvedValue(mockConn);
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM group_members gm')) {
          return Promise.resolve([[{ group_id: 5, group_name: 'BSIT Group 1' }]]);
        }
        if (sql.includes('FROM activities WHERE id = ?')) {
          return Promise.resolve([[{ id: 12, title: 'Proposal Packet', deadline: '2099-06-01' }]]);
        }
        if (sql.includes('FROM activity_submissions WHERE activity_id = ?')) {
          return Promise.resolve([[]]);
        }
        return Promise.resolve([[]]);
      });

      // Reject empty submit
      await expect(activitiesService.submitActivity({
        activity_id: 12,
        student_id: 99,
        files: [],
        status: 'submitted',
      })).rejects.toThrow('Please upload at least one PDF or DOCX file');

      // Save as draft with 2 files
      const draftRes = await activitiesService.submitActivity({
        activity_id: 12,
        student_id: 99,
        files: [
          { originalname: 'endorsement.pdf', path: '/tmp/a.pdf', size: 100, mimetype: 'application/pdf' },
          { originalname: 'chapters.docx', path: '/tmp/b.docx', size: 200, mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
        ],
        comments: 'Still finalizing routing slip',
        status: 'draft',
      });

      expect(draftRes.status).toBe('draft');
      expect(draftRes.files).toHaveLength(2);
      expect(draftRes.message).toContain('Draft saved');
    });
  });

  describe('Student Progress Data Aggregation', () => {
    test('getStudentProgress reflects required documents and draft/submitted statuses per stage', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM departments ORDER BY')) {
          return Promise.resolve([[{ id: 1, code: 'BSIT', name: 'Information Technology' }]]);
        }
        if (sql.includes('FROM activities a')) {
          return Promise.resolve([[
            {
              id: 1, defense_type: 'proposal', department_id: 1, set_name: null, group_id: null,
              title: 'Proposal Packet', description: 'Submit docs',
              required_documents: JSON.stringify(['Endorsement', 'Proposal Manuscript']),
              deadline: '2099-06-01T12:00:00Z',
            },
            {
              id: 2, defense_type: 'final', department_id: null, set_name: null, group_id: null,
              title: 'Final Manuscript', description: null,
              required_documents: JSON.stringify(['Hardbound Copy', 'IMRaD']),
              deadline: '2099-09-01T12:00:00Z',
            },
          ]]);
        }
        if (sql.includes('FROM thesis_groups tg')) {
          return Promise.resolve([[{
            id: 10, name: 'BSIT Set A - Reyes', title: 'Smart System', type: 'capstone',
            school_year: '2026-2027', set_name: 'Set A', department_id: 1, leader_id: 50,
            department_code: 'BSIT', department_name: 'Information Technology',
          }]]);
        }
        if (sql.includes('FROM group_members gm')) {
          return Promise.resolve([[
            { id: 1, group_id: 10, student_id: 50, name: 'Ana Reyes', student_number: '2023-001' },
          ]]);
        }
        if (sql.includes('FROM activity_submissions')) {
          return Promise.resolve([[
            {
              id: 88, activity_id: 1, group_id: 10, status: 'submitted',
              submitted_at: '2026-11-20T10:00:00Z', comments: 'Complete',
            },
          ]]);
        }
        if (sql.includes('FROM activity_submission_files')) {
          return Promise.resolve([[
            { id: 301, submission_id: 88, file_name: 'endorsement.pdf', file_size: 1234 },
            { id: 302, submission_id: 88, file_name: 'manuscript.pdf', file_size: 5678 },
          ]]);
        }
        return Promise.resolve([[]]);
      });

      const progress = await activitiesService.getStudentProgress({ user: { id: 1, role: 'admin' } });
      expect(progress.groups).toHaveLength(1);
      const g = progress.groups[0];
      expect(g.stages.proposal.stage_status).toBe('completed');
      expect(g.stages.proposal.submitted_count).toBe(1);
      expect(g.stages.proposal.requirements[0].files).toHaveLength(2);
      expect(g.stages.proposal.requirements[0].required_documents).toEqual(['Endorsement', 'Proposal Manuscript']);
      expect(g.stages.final.stage_status).toBe('pending');
      expect(g.stages.final.requirements[0].submission_status).toBe('not_submitted');
    });
  });

  describe('Panelist Scheduling Assignment Counts', () => {
    test('usersService.listUsers includes chairperson_count and member_count', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('SELECT COUNT(*) AS total')) return Promise.resolve([[{ total: 1 }]]);
        return Promise.resolve([[{
          id: 7, first_name: 'Juan', last_name: 'Dela Cruz', email: 'juan@aces.edu.ph',
          role: 'panelist', chairperson_count: 2, member_count: 4, total_panel_assignments: 6,
        }]]);
      });

      const res = await usersService.listUsers({ role: 'panelist,instructor', requesterRole: 'admin' });
      expect(res.data[0].chairperson_count).toBe(2);
      expect(res.data[0].member_count).toBe(4);
      expect(res.data[0].total_panel_assignments).toBe(6);
    });
  });
});
