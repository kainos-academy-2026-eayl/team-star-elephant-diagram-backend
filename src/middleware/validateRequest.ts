import type { RequestHandler } from 'express';
import type { z } from 'zod';

interface RequestSchemas {
	params?: z.ZodType;
	query?: z.ZodType;
	body?: z.ZodType;
}

export const validatedRequestKey = 'validated';

export interface ValidatedRequest<Params = unknown, Query = unknown, Body = unknown> {
	params: Params;
	query: Query;
	body: Body;
}

// Parses each part of the request and exposes the result on res.locals.validated.
// Failures are passed to the app-level ZodError handler, which responds with 400.
export function validateRequest(schemas: RequestSchemas): RequestHandler {
	return (req, res, next) => {
		try {
			res.locals[validatedRequestKey] = {
				params: schemas.params?.parse(req.params),
				query: schemas.query?.parse(req.query),
				body: schemas.body?.parse(req.body ?? {}),
			};
			next();
		} catch (error) {
			next(error);
		}
	};
}
