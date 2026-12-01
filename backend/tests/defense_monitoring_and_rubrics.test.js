const jwt = require('jsonwebtoken');
const request = require('supertest');
const db = require('../src/config/database');
const schedulesService = require('../src/modules/schedules/schedules.service');
const evaluationsService = require('../src/modules/evaluations/evaluations.service');

describe('Defense Scheduling, Monitoring & Rubric Management Suite', () => {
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

  describe('Single Group per Defense Schedule', () => {
    test('createSchedule rejects multiple groups', async () => {
      await expect(schedulesService.createSchedule({
        venue_id: 1,
        defense_type: 'proposal',
        scheduled_date: '2099-05-01',
        time_slots: ['8:00-8:30'],
        panelists: [],
        group_ids: [1, 2],
        created_by: 1,
      })).rejects.toThrow('Only one group can be assigned per defense schedule.');
    });

    test('createSchedule rejects overlapping schedule for the same group', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM defense_schedules') && sql.includes('venue_id = ?')) {
          return Promise.resolve([[]]);
        }
        if (sql.includes('FROM schedule_groups sg') && sql.includes('sg.group_id IN (?)')) {
          return Promise.resolve([[{ id: 99, time_slots: JSON.stringify(['8:00-8:30']), group_name: 'BSIT Group 1' }]]);
        }
        return Promise.resolve([[]]);
      });

      await expect(schedulesService.createSchedule({
        venue_id: 2,
        defense_type: 'proposal',
        scheduled_date: '2099-05-01',
        time_slots: ['8:00-8:30'],
        panelists: [],
        group_ids: [1],
        created_by: 1,
      })).rejects.toThrow('BSIT Group 1 already has an overlapping defense schedule');
    });

    test('updateSchedule rejects multiple groups', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM defense_schedules ds')) {
          return Promise.resolve([[{
            id: 5, venue_id: 1, defense_type: 'proposal',
            scheduled_date: '2099-05-01', time_slots: JSON.stringify(['8:00-8:30']),
            status: 'scheduled', notes: null, minutes_photo: null,
          }]]);
        }
        return Promise.resolve([[]]);
      });

      await expect(schedulesService.updateSchedule(5, {
        group_ids: [10, 11],
      })).rejects.toThrow('Only one group can be assigned per defense schedule.');
    });
  });

  describe('Student Defense Monitoring', () => {
    test('getDefenseMonitoring organizes groups by program and builds Proposal-to-Final stages', async () => {
      const capturedQueries = [];
      db.query = jest.fn().mockImplementation((sql, params) => {
        capturedQueries.push({ sql, params });
        if (sql.includes('FROM departments ORDER BY')) {
          return Promise.resolve([[
            { id: 1, code: 'BSIT', name: 'Bachelor of Science in Information Technology' },
            { id: 2, code: 'BSBA', name: 'Bachelor of Science in Business Administration' },
          ]]);
        }
        if (sql.includes('FROM thesis_groups tg')) {
          return Promise.resolve([[{
            id: 10, name: 'BSIT Set A - Cruz et al.', title: 'AI Archive', type: 'capstone',
            school_year: '2026-2027', set_name: 'Set A', department_id: 1, leader_id: 100,
            adviser_id: 20, instructor_id: 21, adviser_status: 'approved',
            department_code: 'BSIT', department_name: 'Bachelor of Science in Information Technology',
            leader_name: 'Juan Cruz', adviser_name: 'Prof. Adviser', instructor_name: 'Prof. Research',
          }]]);
        }
        if (sql.includes('FROM group_members gm')) {
          return Promise.resolve([[
            { id: 1, group_id: 10, student_id: 100, name: 'Juan Cruz', student_number: '2023-001', email: 'juan@aces.edu.ph' },
            { id: 2, group_id: 10, student_id: null, name: 'Maria Santos', student_number: null, email: null },
          ]]);
        }
        if (sql.includes('FROM schedule_groups sg')) {
          return Promise.resolve([[
            {
              group_id: 10, schedule_id: 50, defense_type: 'proposal',
              scheduled_date: '2026-10-01', time_slots: JSON.stringify(['8:00-8:30']),
              status: 'completed', venue_id: 1, venue_name: 'Room 101',
            },
            {
              group_id: 10, schedule_id: 51, defense_type: 'outline',
              scheduled_date: '2026-11-15', time_slots: JSON.stringify(['9:00-10:00']),
              status: 'scheduled', venue_id: 1, venue_name: 'Room 101',
            },
          ]]);
        }
        if (sql.includes('FROM schedule_panelists sp')) {
          return Promise.resolve([[
            { schedule_id: 50, panelist_id: 30, role_label: 'chairperson', full_name: 'Chair Person' },
          ]]);
        }
        if (sql.includes('FROM evaluations e')) {
          return Promise.resolve([[
            {
              id: 200, schedule_id: 50, group_id: 10, panelist_id: 30, status: 'submitted',
              decision: 'approved', research_output_score: 92, oral_presentation_score: 88,
              role_label: 'chairperson',
            },
          ]]);
        }
        return Promise.resolve([[]]);
      });

      const resOffice = await schedulesService.getDefenseMonitoring({
        search: 'Maria',
        include_scores: true,
      });

      expect(resOffice.programs).toHaveLength(2);
      expect(resOffice.programs[0].group_count).toBe(1);
      expect(resOffice.groups).toHaveLength(1);
      expect(resOffice.groups[0].stages.proposal.status).toBe('completed');
      expect(resOffice.groups[0].stages.proposal.decision).toBe('approved');
      expect(resOffice.groups[0].stages.proposal.avg_research_output_score).toBe(92);
      expect(resOffice.groups[0].stages.outline.status).toBe('scheduled');
      expect(resOffice.groups[0].stages['pre-final'].status).toBe('not_scheduled');
      expect(resOffice.groups[0].stages.final.status).toBe('not_scheduled');

      // Research Adviser view omits rubric numeric scores and scopes by adviser_user_id
      const resAdviser = await schedulesService.getDefenseMonitoring({
        adviser_user_id: 21,
        include_scores: false,
      });
      expect(resAdviser.groups[0].stages.proposal.avg_research_output_score).toBeUndefined();
      const groupSql = capturedQueries.find(q => q.sql.includes('FROM thesis_groups tg') && q.params.includes(21));
      expect(groupSql).toBeDefined();
    });
  });

  describe('Rubrics-Based Scoring & Rubric Editor', () => {
    test('createCriterion and updateCriterion persist and sync weight', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('MAX(sort_order)')) return Promise.resolve([[{ next_order: 6 }]]);
        if (sql.includes('INSERT INTO evaluation_criteria')) return Promise.resolve([{ insertId: 15 }]);
        if (sql.includes('FROM evaluation_criteria WHERE id = ?')) {
          return Promise.resolve([[{
            id: 15, defense_type: 'proposal', rubric_group: 'research_output',
            name: 'Methodology', description: 'Sound method', max_score: 20, weight: 20, sort_order: 6, is_active: 1,
          }]]);
        }
        return Promise.resolve([[]]);
      });

      const created = await evaluationsService.createCriterion({
        rubric_group: 'research_output',
        name: 'Methodology',
        description: 'Sound method',
        max_score: 20,
      });
      expect(created.id).toBe(15);
      expect(created.weight).toBe(20);

      const updated = await evaluationsService.updateCriterion(15, { name: 'Methodology & Design', max_score: 25 });
      expect(updated.id).toBe(15);
    });

    test('deleteCriterion soft-deactivates when scores reference it, hard-deletes when unused', async () => {
      // Case 1: referenced in scores -> deactivate
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM evaluation_criteria WHERE id = ?')) return Promise.resolve([[{ id: 1 }]]);
        if (sql.includes('FROM scores WHERE criteria_id = ?')) return Promise.resolve([[{ cnt: 4 }]]);
        return Promise.resolve([{ affectedRows: 1 }]);
      });
      const resUsed = await evaluationsService.deleteCriterion(1);
      expect(resUsed).toEqual({ id: 1, deactivated: true, deleted: false });

      // Case 2: unused -> hard delete
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM evaluation_criteria WHERE id = ?')) return Promise.resolve([[{ id: 2 }]]);
        if (sql.includes('FROM scores WHERE criteria_id = ?')) return Promise.resolve([[{ cnt: 0 }]]);
        return Promise.resolve([{ affectedRows: 1 }]);
      });
      const resUnused = await evaluationsService.deleteCriterion(2);
      expect(resUnused).toEqual({ id: 2, deactivated: false, deleted: true });
    });

    test('listRubricScoresForAdmin aggregates panelist rubric scores per defense session', async () => {
      db.query = jest.fn().mockImplementation((sql) => {
        if (sql.includes('FROM evaluations e')) {
          return Promise.resolve([[
            {
              id: 100, schedule_id: 12, panelist_id: 3, group_id: 8, submission_id: null,
              research_output_score: '90.00', oral_presentation_score: '85.00',
              decision: 'approved', remarks: 'Well done', status: 'submitted',
              submitted_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-01T10:00:00Z',
              panelist_name: 'Dr. Chair', panel_role: 'chairperson',
              defense_type: 'proposal', scheduled_date: '2026-11-01', time_slots: '["8:00-8:30"]',
              schedule_status: 'completed', venue_name: 'Room A',
              group_name: 'BSIT Group A', group_title: 'Smart System', set_name: 'Set A',
              school_year: '2026-2027', department_id: 1, department_code: 'BSIT', department_name: 'BSIT',
              submission_title: null,
            },
          ]]);
        }
        if (sql.includes('FROM scores s')) {
          return Promise.resolve([[
            {
              evaluation_id: 100, criteria_id: 1, raw_score: 40,
              rubric_group: 'research_output', criteria_name: 'Professional Appearance',
              criteria_description: 'Format', max_score: 45, sort_order: 1,
            },
          ]]);
        }
        if (sql.includes('FROM group_members gm')) {
          return Promise.resolve([[
            { group_id: 8, student_id: 55, name: 'Ana Reyes', student_number: '2021-00001' },
          ]]);
        }
        return Promise.resolve([[]]);
      });

      const sessions = await evaluationsService.listRubricScoresForAdmin({ search: 'Ana' });
      expect(sessions).toHaveLength(1);
      expect(sessions[0].group_name).toBe('BSIT Group A');
      expect(sessions[0].avg_research_output_score).toBe(90);
      expect(sessions[0].avg_oral_presentation_score).toBe(85);
      expect(sessions[0].chairperson_decision).toBe('approved');
      expect(sessions[0].evaluations[0].scores).toHaveLength(1);
      expect(sessions[0].evaluations[0].scores[0].criteria_name).toBe('Professional Appearance');
    });
  });

  describe('HTTP Route RBAC & Validation Integration', () => {
    const origSecret = process.env.JWT_SECRET;
    let app;

    beforeAll(() => {
      process.env.JWT_SECRET = 'test-secret-key';
      app = require('../src/app');
    });

    afterAll(() => {
      process.env.JWT_SECRET = origSecret;
    });

    const signUser = (role) => jwt.sign({ id: 99, role, email: `${role}@aces.edu.ph` }, 'test-secret-key');

    test('POST /api/v1/schedules rejects more than 1 group_id with 422', async () => {
      const token = signUser('admin');
      const res = await request(app)
        .post('/api/v1/schedules')
        .set('Authorization', `Bearer ${token}`)
        .send({
          defense_type: 'proposal',
          scheduled_date: '2099-05-10',
          time_slots: ['8:00-8:30'],
          group_ids: [1, 2],
        });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('Only one group can be assigned');
    });

    test('GET /api/v1/schedules/monitoring allows admin and instructor, forbids student', async () => {
      db.query = jest.fn().mockResolvedValue([[]]);

      const stuRes = await request(app)
        .get('/api/v1/schedules/monitoring')
        .set('Authorization', `Bearer ${signUser('student')}`);
      expect(stuRes.status).toBe(403);

      const instRes = await request(app)
        .get('/api/v1/schedules/monitoring')
        .set('Authorization', `Bearer ${signUser('instructor')}`);
      expect(instRes.status).toBe(200);

      const adminRes = await request(app)
        .get('/api/v1/schedules/monitoring')
        .set('Authorization', `Bearer ${signUser('admin')}`);
      expect(adminRes.status).toBe(200);
    });

    test('GET /api/v1/evaluations/rubric-scores and POST /criteria are restricted to Research Office (admin/superadmin)', async () => {
      db.query = jest.fn().mockResolvedValue([[]]);

      const panelRes = await request(app)
        .get('/api/v1/evaluations/rubric-scores')
        .set('Authorization', `Bearer ${signUser('panelist')}`);
      expect(panelRes.status).toBe(403);

      const adminRes = await request(app)
        .get('/api/v1/evaluations/rubric-scores')
        .set('Authorization', `Bearer ${signUser('admin')}`);
      expect(adminRes.status).toBe(200);

      const instCritRes = await request(app)
        .post('/api/v1/evaluations/criteria')
        .set('Authorization', `Bearer ${signUser('instructor')}`)
        .send({ rubric_group: 'research_output', name: 'Test', max_score: 10 });
      expect(instCritRes.status).toBe(403);
    });
  });
});
